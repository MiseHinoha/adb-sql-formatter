// 仓内自测：不依赖外部 SQL 脚本仓，用 test/fixtures 下的脱敏样本
// 校验四件事：代码骨架不变、二次格式化幂等、建表结构符合约定、缺分号检测段数正确
// 运行：node test-selfcheck.js
const fs = require('fs');
const path = require('path');
const { formatSql, findStatements, toEol, EXTRA_FUNCTION_NAMES: EXTRA_FN } = require('./formatter-core');

const cfg = {
	keywordCase: 'lower',
	expressionWidth: 100,
	logicalOperatorNewline: 'before',
	linesBetweenQueries: 1,
};

// 剥离注释与空白后的代码骨架，用于验证重排没有改动实质内容
function skeleton(text) {
	let out = '';
	let quote = null;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quote) {
			out += c;
			if (c === quote && text[i - 1] !== '\\') quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === '`') {
			quote = c;
			out += c;
			continue;
		}
		if (c === '-' && text[i + 1] === '-') {
			const nl = text.indexOf('\n', i);
			i = nl < 0 ? text.length : nl;
			continue;
		}
		if (c === '/' && text[i + 1] === '*') {
			const end = text.indexOf('*/', i + 2);
			i = end < 0 ? text.length : end + 1;
			continue;
		}
		if (!/\s/.test(c)) out += c;
	}
	return out.toLowerCase();
}

// 按空行分段（fixture 里语句之间留空行）；丢掉纯注释段，末尾分号可有可无
function splitStatements(text) {
	return text
		.split(/\n\s*\n/)
		.map((b) => b.trim())
		.filter(Boolean)
		.filter((b) =>
			b
				.split('\n')
				.some((l) => /^\s*(create|insert|update|delete|select|with|alter|drop)\b/i.test(l))
		);
}

let fail = 0;
const check = (name, cond, extra = '') => {
	if (!cond) fail++;
	console.log(`${cond ? '  OK  ' : ' FAIL '} ${name}${extra ? '  ' + extra : ''}`);
};

const fixtureDir = path.join(__dirname, 'test', 'fixtures');
const files = fs.readdirSync(fixtureDir).filter((f) => /\.sql$/i.test(f));
console.log(`自测样本：${files.join(', ')}\n`);

files.forEach((f) => {
	const text = fs.readFileSync(path.join(fixtureDir, f), 'utf8');
	splitStatements(text).forEach((stmt, i) => {
		const tag = `${f} #${i + 1}`;
		let once;
		try {
			once = formatSql(stmt, cfg, 4);
		} catch (e) {
			check(`${tag} 格式化不抛错`, false, e.message.slice(0, 60));
			return;
		}
		check(`${tag} 代码骨架不变`, skeleton(once) === skeleton(stmt));
		check(`${tag} 二次格式化幂等`, formatSql(once, cfg, 4) === once);
		check(`${tag} 不新增分号`, (once.match(/;/g) || []).length <= (stmt.match(/;/g) || []).length);

		// 建表结构约定：distribute by / partition by / primary key / 表 comment 各自成行
		if (/^create\s+table/i.test(stmt)) {
			const lines = once.split('\n');
			const atLineStart = (re) => lines.some((l) => re.test(l.trim()));
			// 按原语句里真实存在的表选项断言（广播表没有 partition by，不该要求）
			if (/\bdistributed?\s+by\b/i.test(stmt)) {
				check(`${tag} 分布键独立成行`, atLineStart(/^(distribute|distributed)\s+by\b/));
			}
			if (/\bpartition\s+by\b/i.test(stmt)) {
				check(`${tag} 分区子句独立成行`, atLineStart(/^partition\s+by\b/));
			}
			check(`${tag} primary key 独立成行`, lines.some((l) => /^,?\s*primary key\s*\(/i.test(l.trim())));
			check(
				`${tag} 表 comment 独立成行`,
				lines.some((l) => /^comment\b/i.test(l.trim()) && !/^(distribute|distributed|partition)\b/i.test(l.trim()))
			);
			check(`${tag} 关键字已小写`, !/(^|\s)(SELECT|FROM|WHERE|DISTRIBUTE|PRIMARY KEY)(\s|$)/.test(once));
			// 关键字纵向对齐：含 comment 的列定义行，comment 必须落在同一列
			const comCols = lines
				.filter((l) => /^\s*,?\s*\w+\s+\w+/.test(l) && /\bcomment\s/i.test(l))
				.map((l) => l.indexOf('comment'));
			check(
				`${tag} 列定义 comment 对齐`,
				comCols.length < 2 || new Set(comCols).size === 1,
				comCols.join(',')
			);
		}
	});
});

// ADB 专有函数紧贴：补进方言函数表后由排版器自己贴住括号，且不得误伤表名/关键字位置的括号
const UPPER = Object.assign({}, cfg, { keywordCase: 'upper' });
const oneLine = (s) => formatSql(s, cfg, 4).replace(/\n\t?/g, ' ').replace(/\s+/g, ' ').trim();
console.log('');
EXTRA_FN.forEach((fn) => {
	const src = 'select ' + fn + ' (a, b) from t';
	const out = oneLine(src);
	check(`ADB 函数紧贴 ${fn}(a, b)`, out.includes(fn.toLowerCase() + '(a, b)'), JSON.stringify(out));
	check(`${fn} 二次格式化幂等`, formatSql(out, cfg, 4) === formatSql(formatSql(src, cfg, 4), cfg, 4));
});
[
	['表名位置不剥空格 insert into t (a, b)', 'insert into demo_stats.t (a, b) values (1, 2)', /t \(a, b\)/],
	['窗口子句不剥空格 over (', 'select row_number() over (partition by a order by b) as rn from t', /over \(/],
	['未知函数保持排版器原样 some_udf (', 'select some_udf (a) from t', /some_udf \(/],
	['注释内不动', "select a from t -- nvl (b, 0)\n", /-- nvl \(b, 0\)/],
	['字符串内不动', "select 'nvl (x)' as s from t", /'nvl \(x\)'/],
].forEach(([name, src, re]) => check(name, re.test(oneLine(src) + '\n'), JSON.stringify(oneLine(src))));
check(
	'keywordCase=upper 时函数名跟随大写',
	/NVL\(a, 0\)/.test(formatSql('select nvl(a, 0) from t', UPPER, 4)),
	'进了函数表就等于吃 keywordCase，与 SUM/COUNT 同口径'
);

// 1.5.0 排版回归：逗号行缩进（任意 tabWidth）/ 窗口子句不换行 / 建表关键字纵向对齐
console.log('');
[2, 3, 4, 8].forEach((w) => {
	const out = formatSql('select a, b, c from t', cfg, w);
	check(
		`tabWidth=${w}：逗号行与首个字段同级缩进`,
		/^select\n	a\n	, b\n	, c\n	from t$/m.test(out),
		JSON.stringify(out)
	);
});

const windowShort = formatSql(
	'select row_number() over (partition by user_id order by dt desc) as rn, count(1) over() as c from t',
	cfg,
	4
);
check(
	'窗口子句保持一行 over (partition by … order by …)',
	/row_number\(\) over \(partition by user_id order by dt desc\) as rn/.test(windowShort),
	JSON.stringify(windowShort)
);
const windowLongSql =
	'select row_number() over (partition by user_id, shop_id, city_code, province_code order by dt desc, amount desc, order_id asc, uid desc) as rn from t';
const windowLong = formatSql(windowLongSql, cfg, 4);
check(
	'窗口子句超过 expressionWidth 时仍换行',
	/\n		partition by user_id\n/.test(windowLong),
	JSON.stringify(windowLong)
);
check('窗口子句合并不改变代码骨架', skeleton(windowLong) === skeleton(formatSql(windowLong, cfg, 4)));

const ddlSrc = `create table demo_align (order_id bigint not null comment '订单id', uid bigint not null comment '下单用户', amount decimal(18, 4) not null comment '付费金额', primary key (order_id)) distribute by hash(uid) partition by value(order_id) comment = 'DWD-订单';`;
const alignOut = formatSql(ddlSrc, cfg, 4);
const alignLines = alignOut.split('\n');
const at = (i, word) => alignLines[i].indexOf(word);
check(
	'列名纵向对齐（首行补 2 空格抵消前置逗号）',
	at(2, 'order_id') === at(3, 'uid') && at(3, 'uid') === at(4, 'amount'),
	[at(2, 'order_id'), at(3, 'uid'), at(4, 'amount')].join(',')
);
check(
	'类型纵向对齐',
	at(2, 'bigint') === at(3, 'bigint') && at(3, 'bigint') === at(4, 'decimal(18, 4)'),
	[at(2, 'bigint'), at(3, 'bigint'), at(4, 'decimal(18, 4)')].join(',')
);
check(
	'comment 关键字纵向对齐',
	at(2, 'comment') === at(3, 'comment') && at(3, 'comment') === at(4, 'comment'),
	[at(2, 'comment'), at(3, 'comment'), at(4, 'comment')].join(',')
);
check(
	'表选项 by / = 纵向对齐',
	/^distribute by /m.test(alignOut) && /^partition  by /m.test(alignOut) && /^comment    = /m.test(alignOut),
	JSON.stringify(alignLines.slice(7).join(' | '))
);
check('建表对齐幂等', formatSql(alignOut, cfg, 4) === alignOut);
check('建表对齐不改变代码骨架', skeleton(alignOut) === skeleton(ddlSrc));
// 1.5.1 排版回归：换行符归一 —— CRLF 文档里的 /**/ 块注释不再被撑出空行
console.log('');
const crlfSrc =
	'/*\r\n活动流水\r\n送礼人数\r\n奖池投入\r\n*/\r\nselect a, b\r\nfrom t\r\nwhere a = 1;\r\n';
const lfSrc = crlfSrc.replace(/\r\n/g, '\n');
const crlfOut = formatSql(crlfSrc, cfg, 4);
check('换行符归一：CRLF 与 LF 输入产出同一结果', crlfOut === formatSql(lfSrc, cfg, 4));
check('换行符归一：核心输出不含 CR', !/\r/.test(crlfOut), JSON.stringify(crlfOut));
// 扩展按文档换行符回写 = 一次「保存即格式化」；连做三次，注释行数与内容都必须稳定
let saved = crlfSrc;
for (let i = 0; i < 3; i++) saved = toEol(formatSql(saved, cfg, 4), '\r\n');
check('CRLF 块注释：连存三次不出现 CRCR（编辑器会把它显示成空行）', !/\r\r/.test(saved));
check(
	'CRLF 块注释：正文既不被补空行、也不重排',
	saved.split('\r\n').slice(0, 6).join('|') === '/*|活动流水|送礼人数|奖池投入|*/|select',
	JSON.stringify(saved.split('\r\n').slice(0, 6))
);
check('CRLF 块注释：再次保存结果不变（幂等，空行不会越滚越多）', toEol(formatSql(saved, cfg, 4), '\r\n') === saved);
check('LF 文档不会被改成 CRLF', !/\r/.test(toEol(formatSql(lfSrc, cfg, 4), '\n')));

// 1.5.2 排版回归：字段末尾的 -- 行注释不再把每个字段撑成两行
console.log('');
const cmtSrc =
	'select\n' +
	'    a.administrator_uid as bd_uid -- BD的uid\n' +
	'    ,b.no as bd_id -- BD的migo_id\n' +
	'    ,a.areas -- bd 负责的区域\n' +
	'from overseas.room_guilid_administrator_authority as a\n' +
	'where a.is_bd = 1;';
const cmtOut = formatSql(cmtSrc, cfg, 4);
const cmtExpect =
	'select\n' +
	'\ta.administrator_uid as bd_uid -- BD的uid\n' +
	'\t, b.no as bd_id -- BD的migo_id\n' +
	'\t, a.areas -- bd 负责的区域\n' +
	'\tfrom overseas.room_guilid_administrator_authority as a\n' +
	'\twhere a.is_bd = 1;';
check('行尾注释：字段与后续逗号行之间不再多出空行', cmtOut === cmtExpect, JSON.stringify(cmtOut));
check('行尾注释：注释留在字段同一行、行数不翻倍', cmtOut.split('\n').length === 6, cmtOut.split('\n').length + ' 行');
check('行尾注释：幂等', formatSql(cmtOut, cfg, 4) === cmtOut);
check('行尾注释：不改变代码骨架', skeleton(cmtOut) === skeleton(cmtSrc));
// 字符串字面量里的 -- 不是注释，不能被当成「行尾注释」而误删空行
const { hasTrailingLineComment } = require('./formatter-core')._internals;
console.log('');
check("行尾注释判定：'a--b' 这种字符串里的 -- 不算", hasTrailingLineComment("select 'a--b' as x") === false);
check('行尾注释判定：真正的行尾注释算', hasTrailingLineComment('select a.x as y -- c') === true);
check('行尾注释判定：/* */ 块注释不算行注释', hasTrailingLineComment('select a.x /* c */') === false);
// 注释/字符串里行尾的逗号不是分隔符：commaPosition:before 的搬逗号后处理不许动它
console.log('');
const allCommentSrc = "-- create table t\n-- (\n--     dt date not null COMMENT '日',\n--     uid bigint not null COMMENT '用户'\n-- ) distributed by hash(uid);\n";
check('纯注释 SQL：原样保留，逗号不被拆到下一行', formatSql(allCommentSrc, cfg, 4) === allCommentSrc.trimEnd(), JSON.stringify(formatSql(allCommentSrc, cfg, 4)));
check("注释里行尾逗号：-- comment, 不被搬成前置逗号", formatSql('-- comment,\nselect 1;', cfg, 4).startsWith('-- comment,\n'));
check("块注释行尾逗号不拆行", formatSql('/*\na,\nb\n*/\nselect 1;', cfg, 4).startsWith('/*\na,\nb\n*/'));
check("多行字符串里的逗号不变", formatSql("select 'a,\nb' as x from t;", cfg, 4).indexOf("'a,\nb'") >= 0);
// 语法错：报错只取第一行（解析器后面那几百行 expected token 不进用户视线），并拆出行列号
const errInfo = (() => {
	try {
		formatSql("select 'abc from t;", cfg, 4);
		return null;
	} catch (e) {
		return require('./formatter-core').describeFormatError(e);
	}
})();
console.log('');
check(
	'语法错：报错收敛成一行并带行列号',
	!!errInfo && errInfo.message.length < 120 && errInfo.line === 1 && errInfo.column === 8,
	JSON.stringify(errInfo)
);
check(
	'语法错：报错正文里不留解析器原文的 expected 列表',
	!!errInfo && !/I was expecting|token based on|Instead/.test(errInfo.message),
	JSON.stringify(errInfo && errInfo.message)
);

// 1.6.0 结构缩进（可选）：indentMode = flat / nested / nested-on
console.log('');
const structured = [
	'select',
	'a.id',
	', b.amount',
	'from ods_user a',
	'left join ods_order b on a.id = b.user_id',
	'left join dim_city c on b.city_id = c.id',
	"where a.dt = '${bizdate}'",
	'and b.status = 1',
	'and c.city in (\'北京\', \'上海\');',
].join('\n');
const flatOut = formatSql(structured, cfg, 4);
// 撑爆行宽的条件链：用于验证 nested 模式下 and 续行的缩进（短条件会被同类合行并掉）
const nestedLong = formatSql(
	[
		'select a.id',
		'from ods_user a',
		"where a.dt = '${bizdate}'",
		"and a.note = '这是一条很长很长很长很长很长很长很长很长很长很长很长很长的条件'",
		'and b.status = 1;',
	].join('\n'),
	{ ...cfg, indentMode: 'nested' },
	4
);
const nestedOut = formatSql(structured, { ...cfg, indentMode: 'nested' }, 4);
const nestedOnOut = formatSql(structured, { ...cfg, indentMode: 'nested-on' }, 4);
const indentOf = (text, needle) => {
	const line = text.split('\n').find((l) => l.trim().startsWith(needle));
	return line === undefined ? -1 : (line.match(/^\t*/) || [''])[0].length;
};
check('结构缩进：flat 与不传 indentMode 完全一致', flatOut === formatSql(structured, { ...cfg, indentMode: 'flat' }, 4));
check(
	'结构缩进：nested 把 join / and 各降一级',
	indentOf(flatOut, 'from') === 1 &&
		indentOf(flatOut, 'left join') === 1 &&
		indentOf(nestedOut, 'from') === 1 &&
		indentOf(nestedOut, 'left join') === 2 &&
		// 条件链会被 1.7.0 的「同类合行」并掉，所以 and 续行的缩进单独用一条撑爆行宽的条件验
		indentOf(nestedLong, 'and b.status') === 2,
	JSON.stringify([indentOf(nestedOut, 'from'), indentOf(nestedOut, 'left join'), indentOf(nestedLong, 'and b.status')])
);
check(
	'结构缩进：nested-on 再把 on 条件拆成独立一行、比 join 深一级',
	indentOf(nestedOnOut, 'left join') === 2 &&
		indentOf(nestedOnOut, 'on a.id') === 3 &&
		/\n\t\tleft join ods_order b\n\t\t\ton a\.id = b\.user_id/.test(nestedOnOut),
	JSON.stringify(nestedOnOut.split('\n').slice(4, 10))
);
check('结构缩进：nested 幂等', formatSql(nestedOut, { ...cfg, indentMode: 'nested' }, 4) === nestedOut);
check('结构缩进：nested-on 幂等', formatSql(nestedOnOut, { ...cfg, indentMode: 'nested-on' }, 4) === nestedOnOut);
check('结构缩进：nested 不改变代码骨架', skeleton(nestedOut) === skeleton(flatOut));
check('结构缩进：nested-on 不改变代码骨架', skeleton(nestedOnOut) === skeleton(flatOut));
// 真坑：多行字符串内部的第二行不许被补缩进（补了就是把 tab 打进引号里 = 改数据）
const multiline = "select a.id, a.note\nfrom ods_user a\nwhere a.note in ('第一行\n第二行')\nand a.x > 0;";
for (const mode of ['nested', 'nested-on']) {
	const out = formatSql(multiline, { ...cfg, indentMode: mode }, 4);
	check(
		`结构缩进/${mode}：多行字符串内部原样（不补 tab）`,
		skeleton(out) === skeleton(formatSql(multiline, cfg, 4)) && !/\n\t第二行/.test(out),
		JSON.stringify(out.split('\n').slice(2, 4))
	);
}
// 语料压测：每个 fixture 在两种模式下都要求「骨架不变 + 幂等」
console.log('');
const fixtures = fs.readdirSync(path.join(__dirname, 'test', 'fixtures')).filter((f) => /\.sql$/i.test(f));
fixtures.forEach((f) => {
	const src = fs.readFileSync(path.join(__dirname, 'test', 'fixtures', f), 'utf8');
	const flat = formatSql(src, cfg, 4);
	['nested', 'nested-on'].forEach((mode) => {
		const out = formatSql(src, { ...cfg, indentMode: mode }, 4);
		check(
			`结构缩进/${mode}/${f}：骨架不变且幂等`,
			skeleton(out) === skeleton(flat) && formatSql(out, { ...cfg, indentMode: mode }, 4) === out
		);
	});
});



// 交接给运营的占位符：${bizdate}、带格式说明的中文 ${年月：格式yyyymm。如：202611}
// 坑：mysql 方言把 $ 当标识符字符，占位符贴在表名尾部时排版器会抛 Parse error: Unexpected "{"
console.log('');
const PH = '${年月：格式yyyymm。如：202611}';
const phSrc = [
	'select',
	'a.id',
	', b.amount',
	'from order_gift_send_record_' + PH + ' a',
	'left join dim_' + PH + ' b on a.id = b.user_id',
	"where a.dt = '${bizdate}'",
	'and b.kind = ${kind};',
].join('\n');
let phOut = '';
let phErr = '';
try {
	phOut = formatSql(phSrc, cfg, 4);
} catch (e) {
	phErr = e.message.slice(0, 120);
}
check('占位符：贴表名尾部也能排版（不再 Parse error）', phErr === '', phErr);
check('占位符：原文一字不差留在输出里', phOut.indexOf('order_gift_send_record_' + PH) >= 0 && phOut.indexOf('dim_' + PH) >= 0);
check('占位符：表名与占位符之间不被插入空格', !/[A-Za-z0-9_]\s+\$\{/.test(phOut), JSON.stringify(phOut.split('\n').filter((l) => l.indexOf('${') >= 0)));
check('占位符：输出里不留内部占位标记', phOut.indexOf('__adbparam') < 0);
check('占位符：多处占位符互不串位', phOut.split(PH).length === 3 && phOut.indexOf('b.kind = ${kind}') >= 0, phOut.split(PH).length - 1 + ' 处长占位符');
check('占位符：二次格式化幂等', phOut !== '' && formatSql(phOut, cfg, 4) === phOut);
check('占位符：代码骨架不变', phOut !== '' && skeleton(phOut) === skeleton(phSrc));

// 建表表名里的 $（合法标识符字符，也是 ${...} 的开头）：headMatch 原来的字符类不含 $，
// 匹配到 $ 就断，后缀被当成「名字后面的东西」丢掉 —— 静默改表名，比报错危险得多
['`dwd_gift$2026`', 'dwd_gift$2026', '`dwd_gift_${ym}`'].forEach((name) => {
	const ddlSrc = 'create table ' + name + " (id bigint not null comment '主键', primary key (id)) comment '工具';";
	let out = '';
	try {
		out = formatSql(ddlSrc, cfg, 4);
	} catch (e) {
		out = '';
	}
	check('建表：表名里的 $ 不被吃掉', out.indexOf(name) === 0 || out.split('\n')[0].indexOf(name) >= 0, JSON.stringify(out.split('\n')[0] || ''));
	check('建表：带 $ 的表名二次格式化幂等', out !== '' && formatSql(out, cfg, 4) === out);
});

// 1.7.0 换行策略：A 长逗号列表按行宽打包 / B 短括号块合回一行 / C 条件同类同义合行
console.log('');
const wrapCfg = (opts) => Object.assign({}, cfg, { indentMode: 'nested' }, opts || {});
const maxLineWidth = (text) => Math.max(...text.split('\n').map((l) => l.replace(/\t/g, '    ').length));
const IN50 = Array.from({ length: 50 }, (_, i) => i + 1).join(',');
const in50Src = `select order_id from t_order where shop_id in (${IN50}) and dt = '20261101';`;
const in50Out = formatSql(in50Src, wrapCfg(), 4);

check('长列表：50 个数字不再一条一行', in50Out.split('\n').length <= 12, in50Out.split('\n').length + ' 行');
check('长列表：每行不超过 expressionWidth', maxLineWidth(in50Out) <= 100, maxLineWidth(in50Out));
check('长列表：条目一个不丢（骨架不变）', skeleton(in50Out) === skeleton(in50Src));
check('长列表：二次格式化幂等', formatSql(in50Out, wrapCfg(), 4) === in50Out);
check(
	'长列表：续行沿用前置逗号风格',
	/\n\t\t, 26, 27/.test(in50Out) && /\n\t\t1, 2, 3/.test(in50Out),
	JSON.stringify(in50Out.split('\n').slice(4, 7))
);
check(
	'短列表：整段放得下就一行',
	/\bin \('gz', 'sz', 'sh'\)/.test(formatSql("select * from t where city in ('gz', 'sz', 'sh');", wrapCfg(), 4))
);

// 守卫：带行内注释的列表不动（拼行会把后面的条目吞进注释）
const commentedOut = formatSql('select * from t where a in (\n1, -- one\n2, -- two\n3\n);', wrapCfg(), 4);
check(
	'长列表：带行内注释的列表原样不动',
	commentedOut.split('\n').filter((l) => l.indexOf('--') >= 0).length === 2 && /\n\t\t, 2 -- two/.test(commentedOut),
	JSON.stringify(commentedOut.split('\n').slice(3))
);

// 回归：有条目自己就超宽、打包没有收益时，必须保持原多行，不能吞掉条目行与收尾括号
// （2026-12-11 用户报告：带长参数子查询的 find_in_set(…) 保存后从 `find_in_set(` 处截断）
const longArgSrc =
	"select * from t where find_in_set(lower(a.country), (select data_region_country from overseas.sys_data_region where data_region = 'ae'));";
const longArgOut = formatSql(longArgSrc, wrapCfg(), 4);
check(
	'长列表：条目超宽时保持原多行、不截断',
	/where find_in_set\(\n\t\tlower\(a\.country\)\n\t\t, \(select .*?\)\n\t\);$/.test(longArgOut),
	JSON.stringify(longArgOut.split('\n').slice(-4))
);
check('长列表：条目超宽时骨架不变', skeleton(longArgOut) === skeleton(longArgSrc));
check('长列表：条目超宽时二次格式化幂等', formatSql(longArgOut, wrapCfg(), 4) === longArgOut);

// B：短括号块合回一行
const parenOut = formatSql('select a from t where ((a = 1 and b = 2) or (c = 3 and d = 4));', wrapCfg(), 4);
check(
	'短块：条件分组压成一行',
	/\n\twhere \(\(a = 1 and b = 2\) or \(c = 3 and d = 4\)\);/.test(parenOut),
	JSON.stringify(parenOut.split('\n').slice(3))
);
check(
	'短块：条件里的子查询压成一行',
	/in \(select id from t_user where level > 3\)/.test(
		formatSql("select * from t_order o where o.user_id in (select id from t_user where level > 3) and o.dt = '20261101';", wrapCfg(), 4)
	)
);
check(
	'短块：CTE 体压成一行',
	/base as \(select id, name from t_user where dt = 1\)/.test(
		formatSql('with base as (select id, name from t_user where dt = 1) select * from base;', wrapCfg(), 4)
	)
);
const longCte =
	"with base as (select id, user_name, shop_code, city_code, order_cnt, pay_amt, refund_amt, dt from t_user_wide where dt between '20260101' and '20261101' and status = 1) select * from base;";
check('短块：压平后仍超宽的块保持多行', formatSql(longCte, wrapCfg(), 4).split('\n').length > 8);

// C：条件同类同义合行
const condSrc =
	"select o.order_id from t_order o where o.dt >= '20260101' and o.dt <= '20260131' and o.status = 1 and o.pay_status = 2 and o.city_code = '440300' and o.order_amt > 100;";
const condOut = formatSql(condSrc, wrapCfg(), 4);
check(
	'条件合行：同列区间条件同一行',
	/o\.dt >= '20260101' and o\.dt <= '20260131'/.test(condOut),
	JSON.stringify(condOut.split('\n').slice(3))
);
check(
	'条件合行：同运算符条件同一行',
	/o\.status = 1 and o\.pay_status = 2 and o\.city_code = '440300'/.test(condOut),
	JSON.stringify(condOut.split('\n').slice(3))
);
check('条件合行：骨架不变（运算符顺序不动）', skeleton(condOut) === skeleton(condSrc));
check('条件合行：二次格式化幂等', formatSql(condOut, wrapCfg(), 4) === condOut);
const mixSrc = 'select * from t where a = 1 and b = 2 or c = 3 and d = 4 or e = 5;';
check(
	'条件合行：and/or 混排只改行不改结构',
	skeleton(formatSql(mixSrc, wrapCfg(), 4)) === skeleton(mixSrc) && /a = 1 and b = 2 or c = 3/.test(formatSql(mixSrc, wrapCfg(), 4))
);
check(
	'条件合行：带行内注释的条件整段不动',
	formatSql('select * from t where a = 1 -- 主键\nand b = 2\nand c = 3;', wrapCfg(), 4).split('\n').filter((l) => /^\t+and /.test(l)).length === 2
);

// 守卫：建表语句整段跳过（列定义对齐是既有产出）
const ddlGuardSrc =
	"create table t_demo (id bigint not null comment '主键', user_name varchar(64) not null comment '用户名', pay_amt decimal(18,2) null default 0 comment '金额') distributed by hash(id);";
const ddlGuardOut = formatSql(ddlGuardSrc, wrapCfg(), 4);
check('守卫：建表列定义不被压成一行', ddlGuardOut.split('\n').length >= 6, ddlGuardOut.split('\n').length + ' 行');
check('守卫：建表语句二次格式化幂等', formatSql(ddlGuardOut, wrapCfg(), 4) === ddlGuardOut);

// 守卫：跨行字符串内部不动（合行会把两行并成一行 = 改数据）
const mlOut = formatSql("select a.id, a.note from ods_user a where a.note in ('第一行\n第二行') and a.x > 0;", wrapCfg(), 4);
check('守卫：跨行字符串内部原样', mlOut.indexOf("'第一行\n第二行'") >= 0, JSON.stringify(mlOut));

// 宽度档位：80 / 120 都守住上限
[80, 120].forEach((w) => {
	const out = formatSql(in50Src, wrapCfg({ expressionWidth: w }), 4);
	check(`宽度 ${w}：每行不超上限`, maxLineWidth(out) <= w, maxLineWidth(out));
});

// 开关：三条规则关掉即退回 1.6.x 的逐条一行
const legacyCfg = wrapCfg({ wrapShortBlocks: false, packLongLists: false, packConditions: false });
const legacyOut = formatSql(in50Src, legacyCfg, 4);
check('开关：三条规则关闭后列表逐条一行', legacyOut.split('\n').length >= 40, legacyOut.split('\n').length + ' 行');
check('开关：关闭后仍幂等', formatSql(legacyOut, legacyCfg, 4) === legacyOut);
check(
	'开关：关闭后条件不再合行',
	formatSql('select a from t where ((a = 1 and b = 2) or (c = 3 and d = 4));', legacyCfg, 4).split('\n').length >= 10
);

// 缺分号检测：fixture 里最后一条没有分号，属「末条不报」，前面几条都带分号
const ddlText = fs.readFileSync(path.join(fixtureDir, 'ddl.sql'), 'utf8');
const { segments, missing } = findStatements(ddlText);
check(`缺分号检测：段数 ${segments.length} >= 4`, segments.length >= 4);
check('缺分号检测：无中间断点误报', missing.length === 0, `missing=${missing.length}`);
// alter table 的 DDL 子命令（truncate partition / drop partition|column）不是新语句，不报缺分号
const alterDdl = findStatements(
	'alter table t_demo truncate partition p${bizdate};\nalter table t_demo drop partition p20261230;\nalter table t_demo drop column c;'
);
check('缺分号检测：alter 子命令不误报', alterDdl.segments.length === 3 && alterDdl.missing.length === 0, `segments=${alterDdl.segments.length} missing=${alterDdl.missing.length}`);
check('缺分号检测：真正的漏分号仍报', findStatements('alter table t_demo drop column c\nselect 1;').missing.length === 1);

// 文案一致性：漏了翻译，用户在设置界面会看到 %adbSqlFormatter.xxx% 这种坏值，所以必须当场拦
const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');
const nlsKeys = [...read('package.json').matchAll(/%([A-Za-z][\w.]*)%/g)].map((m) => m[1]);
const nlsEn = JSON.parse(read('package.nls.json'));
const nlsZh = JSON.parse(read('package.nls.zh-cn.json'));
console.log('');
check('nls：manifest 引用的每个 %key% 都有英文与中文文案', nlsKeys.length > 0 && nlsKeys.every((k) => k in nlsEn && k in nlsZh), nlsKeys.length + ' 个 key');
check(
	'nls：中英文案键集合一致',
	JSON.stringify(Object.keys(nlsEn).sort()) === JSON.stringify(Object.keys(nlsZh).sort())
);
check(
	'nls：没有未被 manifest 引用的多余 key',
	Object.keys(nlsEn).every((k) => nlsKeys.includes(k)),
	Object.keys(nlsEn)
		.filter((k) => !nlsKeys.includes(k))
		.join(',')
);
const srcKeys = [...read('extension.js').matchAll(/\bt\(\s*'([^']+)'/g)].map((m) => m[1]);
const bundleTpl = JSON.parse(read('l10n/bundle.l10n.json'));
const bundleZh = JSON.parse(read('l10n/bundle.l10n.zh-cn.json'));
check(
	'l10n：代码里每个英文源文都有中文译文',
	srcKeys.length > 0 && srcKeys.every((k) => k in bundleZh && bundleZh[k] !== k),
	srcKeys.length + ' 条'
);
check(
	'l10n：模板与中文包键集合一致',
	JSON.stringify(Object.keys(bundleTpl).sort()) === JSON.stringify(Object.keys(bundleZh).sort())
);

console.log(fail ? `\n${fail} 项失败` : '\n自测全部通过');
process.exit(fail ? 1 : 0);
