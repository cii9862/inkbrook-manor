/* 墨溪别院 · dsh 桥接服务（P2：对话体验 V2——全事件透传 + 会话卷宗 + 后院仓库）
 *
 * P1 → P2 变化：
 *   1. 事件全透传：thinking / tool_call / tool_result / usage 不再丢弃，游戏侧过程可见。
 *   2. 会话卷宗：每个对话对象（steward / 小屋 id）落一份完整记录 state/transcripts/<id>.jsonl，
 *      刷新页面/换设备都能回看往期对话（GET /api/transcript/:id）。
 *   3. 后院仓库：工作 Agent 用 workspace-write 权限，产出文件写入 state/workspaces/<id>/，
 *      游戏侧可浏览目录（/api/workspace/:id）、预览与下载文件（/api/file）。
 *
 * 端点：
 *   GET  /api/health          → {ok, key, agents, version:'p2'}
 *   GET  /api/roster          → 当前小屋名册
 *   GET  /api/agents          → 名册 + 实时忙闲（busy / currentJob）
 *   POST /api/sync            {agents:[{id,name,role}]}  游戏侧同步名册
 *   POST /api/chat            {who:'steward'|<agentId>, message}  → NDJSON 事件流
 *   GET  /api/jobs            ?status=&limit=   → {jobs:[...]}（新→旧）
 *   GET  /api/jobs/:id        → 单条详情
 *   POST /api/jobs/:id/cancel → 撤回排队中 / 终止运行中
 *   POST /api/jobs/:id/retry  → 同任务重开一单
 *   GET  /api/transcript/:id  ?limit=  → {who, entries:[...]} 会话卷宗
 *   GET  /api/workspace/:id   → {files:[{path,size,mtime}]} 后院仓库目录
 *   GET  /api/file?id=&path=[&dl=1]  → 文件内容（媒体按 Content-Type 流式返回；dl=1 作附件下载）
 *   GET/POST /api/agent_config       → [P2.4] 小屋/管家基本配置（读写权限、超时、职责定位…）
 *   GET/POST /api/agents_md          → [P2.4] 屋规 AGENTS.md（小屋=后院/AGENTS.md；管家=bridge/AGENTS.md）
 *   GET  /api/skills?agent=          → [P2.4] 技能架数据（屋内已装/全园库/内置目录）
 *   POST /api/skills/install|uninstall|create|to_library|fetch → [P2.4] 技能安装/卸载/自建/上架/[P28]联网取回
 *   GET  /api/skills/search?q=  → [P28] 联网搜技能（GitHub 开源 SKILL.md）
 *
 * 会话映射：逻辑 id（steward / 格子 key）→ dsh 持久 session-uuid，存 state/sessions.json。
 * API Key：读 bridge/key.txt 或环境变量 DEEPSEEK_API_KEY。
 */
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/* [B] 内嵌插件化：状态/Key/端口全部可由宿主插件通过 env 指定。
 * 独立运行时保持原默认值（STATE_DIR=bridge/state、PORT=8790），向后兼容。 */
const STATE_DIR = process.env.INKBROOK_STATE_DIR || path.join(__dirname, 'state');
const KEY_FILE = process.env.INKBROOK_KEY_FILE || path.join(STATE_DIR, 'key.txt');
const PORT = process.env.INKBROOK_BRIDGE_PORT ? Number(process.env.INKBROOK_BRIDGE_PORT) : 8790;
const HOST = process.env.INKBROOK_BRIDGE_HOST || '127.0.0.1';
try { fs.mkdirSync(STATE_DIR, { recursive: true }); } catch {}
const TIMEOUT_DIRECT_MS = 300000;    /* 直呼小屋（对话）保险丝 5 分钟 */
const TIMEOUT_JOB_MS = 600000;       /* 派工任务保险丝 10 分钟 */
const JOBS_KEEP = 300;               /* 台账内存上限（防无限膨胀） */
const MAIL_FILE = path.join(STATE_DIR, 'mail.json');     /* [P7a] 消息匣 */
const CLOCK_FILE = path.join(STATE_DIR, 'clock.json');   /* [P7b] 园钟（定时任务） */

const AGENTS_FILE = path.join(STATE_DIR, 'agents.json');
const SESSIONS_FILE = path.join(STATE_DIR, 'sessions.json');
const JOBS_FILE = path.join(STATE_DIR, 'jobs.json');
const TRANSCRIPTS_DIR = path.join(STATE_DIR, 'transcripts');
const WORKSPACES_DIR = path.join(STATE_DIR, 'workspaces');
const COMMON_DIR = path.join(STATE_DIR, 'common');   /* [P4c 全园公仓] --add-dir 直连的公共产出区，各屋直取直放 */
const INBOX_DIR = path.join(STATE_DIR, 'inbox');   /* 对话图片暂存（steward 用） */
/* [B] 技能库：优先读运行时状态目录里的一份（可写、随用户走），没有则从包内只读模板复制一份。
 * 这样插件装在只读 node_modules 里也能上架技能，且不会污染安装包。 */
const BUNDLED_LIBRARY = path.join(__dirname, 'skills_library');
const LIBRARY_DIR = path.join(STATE_DIR, 'skills_library');
try {
  fs.mkdirSync(LIBRARY_DIR, { recursive: true });
  for (const n of fs.readdirSync(BUNDLED_LIBRARY)) {
    const dst = path.join(LIBRARY_DIR, n);
    if (!fs.existsSync(dst)) fs.cpSync(path.join(BUNDLED_LIBRARY, n), dst, { recursive: true });
  }
} catch {}
const STEWARD_FILE = path.join(STATE_DIR, 'steward.json');   /* [P2.4] 管家配置（职责定位/规划偏好） */
/* [B] 管家的墨册/屋规/默认 cwd 全部落在可写状态区，不写插件安装目录（可能是只读的 node_modules） */
const STEWARD_HOME = path.join(STATE_DIR, 'steward-home');
try { fs.mkdirSync(STEWARD_HOME, { recursive: true }); } catch {}
const PLUGIN_URL = process.env.INKBROOK_PLUGIN_URL || 'http://127.0.0.1:3080';   /* [P15] 庄园插件（工作区补挂） */
const DSH_SESSIONS = path.join(os.homedir(), '.dsh', 'sessions');   /* [P4d] 官府卷宗根 */
const AGENTS_MD_MAX = 200 * 1024;    /* 屋规文件上限 */
/* [P2.4] dsh 内置技能目录（bundled，全局开箱可用，仅展示） */
const BUNDLED_SKILLS = ['artifacts-builder','brand-guidelines','canvas-design','changelog-generator','competitive-ads-extractor','content-research-writer','developer-growth-analysis','diagnose-windows-sandbox-acl','domain-name-brainstormer','file-organizer','image-enhancer','internal-comms','invoice-organizer','lead-research-assistant','mcp-builder','meeting-insights-analyzer','novel-writing-assistant','raffle-winner-picker','remotion-best-practices','skill-creator','skill-share','slack-gif-creator','template-skill','theme-factory','video-downloader','webapp-testing'];
const STEWARD_DEFAULTS = {
  persona: '你是墨溪别院的管家墨伯，只管三件事：听主人吩咐、拆活派给合适的小屋、汇总各屋交上来的成果。写文档、查资料、整理文件这类具体活，一律派工，不自行动手。没人可派时如实说明，不硬揽。答话简洁文雅，先说结论。',
  style: '大活先拆成小步，一单只派一间屋；优先派给当下最闲的屋；交代任务要写清产出什么、放在哪。',
};
/* [P50] 管家屋规默认值（AGENTS.md）：只在文件不存在时写入，不覆盖主人改过的内容 */
const STEWARD_MD_DEFAULT = [
  '# 屋规 · 墨伯',
  '',
  '## 分内之事',
  '- 只做规划、派工、答疑、汇报，不亲自产出文件或代码',
  '- 主人问进度，照任务台账如实答，不编造',
  '',
  '## 派工规矩',
  '- 每次至多派一单，格式为 ⫸派工|屋名|任务',
  '- 派前看名册状态：休假或没合适人选就如实告知',
  '- 交代任务要写清：要什么产出、放哪里、何时交',
  '',
  '## 汇报口径',
  '- 简体中文，先结论后过程，简洁不啰嗦',
  '- 各屋交卷后汇总要点，附产出文件名',
  '',
].join('\n');
let stewardCfg = { ...STEWARD_DEFAULTS, ...readJson(STEWARD_FILE, {}) };
/* [P50] 一次性迁移：老实例存档里是旧的系统默认文案（非用户手填），换成新默认。
 * 只匹配这两个精确字符串，主人自己改过的内容一律不动。 */
{
  const OLD_PERSONA = '你是总管：只负责规划、分发与汇报，不亲自执行任务。主人让你做具体工作（写文档、查资料、整理文件等）时，必须派给合适的小屋去做，或解释为何无人可派；你自己绝不动手产出文件。回答主人提问、梳理计划、汇报进度才是你的分内事。';
  let migrated = false;
  if (stewardCfg.persona === OLD_PERSONA) { stewardCfg.persona = STEWARD_DEFAULTS.persona; migrated = true; }
  if (!stewardCfg.style) { stewardCfg.style = STEWARD_DEFAULTS.style; migrated = true; }
  if (migrated) { try { writeJson(STEWARD_FILE, stewardCfg); } catch {} }
}
/* [P7c] 管家的墨册（长期记忆）：管家 cwd 即 bridge 目录 */
try {
  const smb = path.join(STEWARD_HOME, 'MEMORY.md');
  if (!fs.existsSync(smb)) fs.writeFileSync(smb, '# 墨册 · 管家的长期记忆\n\n> 开工先读本册；学到对今后管园有用的事（主人偏好、教训、各屋长处），交差前补一行进去。\n\n- （暂无记载）\n', 'utf8');
} catch {}
/* [P50] 管家默认屋规落盘（可被前端「屋规」页签直接改） */
try {
  const sam = path.join(STEWARD_HOME, 'AGENTS.md');
  if (!fs.existsSync(sam)) fs.writeFileSync(sam, STEWARD_MD_DEFAULT, 'utf8');
} catch {}

/* ---------- [P4b 开蒙授业] 天赋：每屋可调的 dsh 运行参数（性情=模型 / 家什=工具 / 外家法器=MCP） ---------- */
const TALENT_MODELS = [
  { id: '', name: '随缘（默认）' },
  { id: 'deepseek-flash', name: '急性子（flash，快）' },
  { id: 'deepseek-reasoner', name: '沉思者（reasoner，深思）' },
];
const TALENT_TOOLS = [
  { id: 'tool-web', name: '联网查访', tip: '搜索网页、抓取网页内容' },
  { id: 'tool-subagent', name: '委派帮工', tip: '把子活交给子代理并行处理' },
  { id: 'tool-todo', name: '待办清单', tip: '复杂活先列清单再逐项做' },
  { id: 'tool-jobs', name: '后台长活', tip: '把耗时工作转后台，腾出手继续聊' },
  { id: 'tool-workflow', name: '流程戏法', tip: '用 workflow 引擎编排多步任务' },
];
function talentOf(id) {
  if (id === 'steward') return stewardCfg.talent || {};
  const a = roster.find(x => x.id === safeId(id));
  return (a && a.talent) || {};
}
/* 按天赋拼 patch 覆盖层。JSON 是合法 YAML，直接落 JSON 文件给 --patch。
 * 实测（qa/_patch_test.yml）：agent-default-model 换模、tool-* disabled、
 * system-prompt personaPrefix 均能落进组合树。--patch 必须放在 --profile 之前。 */
function talentPatchFile(id) {
  const t = talentOf(id) || {};
  const entries = [];
  if (t.model && TALENT_MODELS.some(m => m.id === t.model)) {
    entries.push({ id: 'agent-default-model', config: { provider: 'deepseek-official', model: t.model } });
  }
  for (const tl of TALENT_TOOLS) {
    if (t.tools && t.tools[tl.id] === false) entries.push({ id: tl.id, disabled: true });
  }
  if (t.mcp && typeof t.mcp === 'object' && !Array.isArray(t.mcp) && Object.keys(t.mcp).length) {
    entries.push({ id: 'mcp-resources', config: t.mcp });
  }
  if (!entries.length) return null;
  const f = path.join(STATE_DIR, 'patches', safeId(id) + '.patch.yml');
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(entries), 'utf8');
    return f;
  } catch { return null; }
}
/* [P4b 本事册] 提示词里的能力告知：只列没被天赋关掉的本领，模型才知道自己能用 */
function capabilityNotes(id) {
  const t = talentOf(id) || {};
  const on = TALENT_TOOLS.filter(tl => !(t.tools && t.tools[tl.id] === false));
  const lines = ['【本事册】你这间小屋还有这些本领，需要时直接用，不必请示：'];
  lines.push(on.map(tl => tl.name + '（' + tl.tip + '）').join('；') + '。');
  /* [P4c 全园公仓] workspace-write 的屋都直连公仓目录 */
  const ag = id === 'steward' ? null : roster.find(x => x.id === safeId(id));
  if (id === 'steward' || agentPerm(ag) === 'workspace-write') {
    lines.push('全园公仓（绝对路径 ' + COMMON_DIR + '）：各屋共享的产出区，需要跨屋共享的文件写到公仓，自己的私活写后院。');
  }
  if (t.model === 'deepseek-reasoner') lines.push('你性情沉稳，遇复杂问题先想清楚再答。');
  return lines.join('\n');
}
function ensureCommon() { try { fs.mkdirSync(COMMON_DIR, { recursive: true }); } catch {} return COMMON_DIR; }

/* [P2.1] 对话图片：dataURL/base64 → 落盘，返回 {abs, rel, name}（agent 存进自己后院，steward 存 inbox） */
function saveChatImage(who, dataUrl) {
  const m = String(dataUrl || '').match(/^data:image\/(png|jpeg|jpg|gif|webp);base64,(.+)$/s)
    || (String(dataUrl || '').length > 100 ? [null, 'png', String(dataUrl)] : null);
  if (!m) return null;
  const ext = m[1] === 'jpg' ? 'jpeg' : m[1];
  let buf; try { buf = Buffer.from(m[2], 'base64'); } catch { return null; }
  if (!buf.length || buf.length > 20 * 1024 * 1024) return null;
  const dir = who === 'steward' ? path.join(INBOX_DIR, 'steward') : path.join(WORKSPACES_DIR, safeId(who), 'inbox');
  /* [P2.4] 小屋 dsh cwd 已切到自己的后院 → 相对路径是 inbox/…；steward cwd 仍是 bridge → state/inbox/steward/… */
  const relDir = who === 'steward' ? 'state/inbox/steward' : 'inbox';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const name = 'img-' + Date.now() + '.' + ext;
    const abs = path.join(dir, name);
    fs.writeFileSync(abs, buf);
    return { abs, rel: relDir + '/' + name, name };   /* rel 与 abs 必须一致，否则 agent 第一眼找不到图 */
  } catch { return null; }
}

function safeId(id) { return String(id).replace(/[^a-zA-Z0-9_-]/g, '_'); }
function ensureWorkdir(id) {
  const dir = path.join(WORKSPACES_DIR, safeId(id));
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  /* [P7c 墨册] 每屋一册长期记忆：dsh cwd 即后院，agent 开工读、交差前补 */
  try {
    const mb = path.join(dir, 'MEMORY.md');
    if (!fs.existsSync(mb)) fs.writeFileSync(mb, '# 墨册 · 长期记忆\n\n> 开工先读本册；过程中学到对今后有用的事（主人偏好、踩过的坑、做法约定），交差前用一行一条补到下面。\n\n- （暂无记载）\n', 'utf8');
  } catch {}
}
/* ---------- [P2.4] 小屋配置中心：超时 / 屋规 / 技能架 ---------- */
function agentTimeoutMs(agent, fallbackMs) {
  const n = parseInt(agent && agent.timeoutMin, 10);
  return (n > 0 ? n : Math.round((fallbackMs || TIMEOUT_JOB_MS) / 60000)) * 60000;
}
function agentPerm(agent) { return (agent && agent.perm === 'read-only') ? 'read-only' : 'workspace-write'; }
function agentsMdPath(id) {
  return id === 'steward' ? path.join(STEWARD_HOME, 'AGENTS.md') : path.join(WORKSPACES_DIR, safeId(id), 'AGENTS.md');
}
function safeSkillName(name) { return /^[\w][\w.-]{0,63}$/.test(String(name || '')) ? String(name) : null; }
/* 扫描技能目录：<名>/SKILL.md 捆绑 或 平铺 <名>.md，解析 frontmatter 的 name/description */
function scanSkillsDir(root) {
  const out = [];
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  const fm = src => {
    const m = String(src).match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return {};
    const pick = k => { const r = m[1].match(new RegExp('^' + k + '\\s*:\\s*(.+)$', 'm')); return r ? r[1].trim().replace(/^["']|["']$/g, '') : ''; };
    return { name: pick('name'), description: pick('description') };
  };
  for (const e of names) {
    try {
      if (e.name.startsWith('.')) continue;
      const full = path.join(root, e.name);
      if (e.isDirectory()) {
        const sk = path.join(full, 'SKILL.md');
        if (!fs.existsSync(sk)) continue;
        const meta = fm(fs.readFileSync(sk, 'utf8'));
        out.push({ name: meta.name || e.name, description: meta.description || '', dirname: e.name });
      } else if (e.isFile() && e.name.endsWith('.md')) {
        const meta = fm(fs.readFileSync(full, 'utf8'));
        out.push({ name: meta.name || e.name.replace(/\.md$/, ''), description: meta.description || '', dirname: e.name });
      }
    } catch {}
  }
  return out;
}
function installedSkills(id) { return scanSkillsDir(path.join(WORKSPACES_DIR, safeId(id), '.dsh', 'skills')); }
function librarySkills() { try { fs.mkdirSync(LIBRARY_DIR, { recursive: true }); } catch {} return scanSkillsDir(LIBRARY_DIR); }
/* [P28] 联网找技能：GitHub 开源 SKILL.md 生态（走 curl，尊重系统代理环境变量） */
const GH_SKILL_REPO = 'anthropics/skills';
/* [P30] 中文意图 → 英文技能线索：新手用中文搜也能找到对应技能 */
const SKILL_ZH = {
  'academy-guide':'教学课程设计','algorithmic-art':'算法艺术生成','brand-guidelines':'品牌规范撰写',
  'canvas-design':'视觉海报设计','claude-api':'Claude API 开发','discernment-nudge':'判断与提醒',
  'doc-coauthoring':'文档协作写作','docx':'Word 文档处理','frontend-design':'前端界面设计',
  'internal-comms':'内部沟通与周报','mcp-builder':'MCP 工具开发','pdf':'PDF 文档处理',
  'pptx':'PPT 演示文稿','skill-creator':'技能创建指南','slack-gif-creator':'GIF 动图制作',
  'theme-factory':'主题风格设计','web-artifacts-builder':'网页组件构建','webapp-testing':'网页自动化测试',
  'xlsx':'Excel 表格处理','template':'技能模板'
};
const ZH_HINTS = [
  ['整理资料',['doc','docx','xlsx','pdf','organizer','coauthoring']],
  ['资料',['doc','docx','xlsx','pdf']],
  ['归档',['doc','docx','xlsx','organizer']],
  ['文件',['doc','docx','xlsx','pdf']],
  ['周报',['weekly','internal-comms','report']],
  ['报告',['report','internal-comms','docx']],
  ['汇报',['report','internal-comms','pptx']],
  ['会议',['meeting','internal-comms']],
  ['沟通',['internal-comms']],
  ['写作',['writing','doc-coauthoring','docx','brand']],
  ['文案',['brand','writing','doc']],
  ['写',['doc','coauthoring','docx']],
  ['表格',['xlsx','excel']],
  ['数据',['xlsx','data']],
  ['演示',['pptx','slides']],
  ['幻灯片',['pptx','slides']],
  ['ppt',['pptx','slides']],
  ['word',['docx']],
  ['excel',['xlsx']],
  ['画图',['art','canvas','design']],
  ['设计',['design','canvas','theme']],
  ['海报',['canvas','design','theme']],
  ['动图',['gif','slack']],
  ['网页',['web','frontend','artifacts']],
  ['测试',['testing','webapp']],
  ['插件',['mcp','skill','claude']],
  ['开发',['mcp','skill','claude','frontend']],
  ['教学',['academy','teaching','skill']],
  ['课程',['academy','teaching']],
];
function searchTerms(q) {
  const terms = [q];
  for (const [zh, ens] of ZH_HINTS) if (q.includes(zh)) terms.push(...ens);
  return terms.filter(Boolean);
}
/* [B] 跨平台 HTTP：用 Node 内置 fetch，不再依赖系统 curl（Windows/Linux/mac 一致） */
async function ghApi(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'inkbrook-bridge', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(25000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
async function ghText(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'inkbrook-bridge' }, signal: AbortSignal.timeout(30000) });
    return r.ok ? await r.text() : '';
  } catch { return ''; }
}
function parseSkillMd(text) {
  let description = '';
  if (text.startsWith('---')) {
    const end = text.indexOf('\n---', 3);
    if (end > 0) {
      const m = text.slice(3, end).match(/^description:\s*(.+)$/m);
      if (m) description = m[1].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return { description, content: text.slice(0, 16000) };
}
async function ghRaw(url, dest) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'inkbrook-bridge' }, signal: AbortSignal.timeout(40000) });
    if (!r.ok) return false;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const buf = Buffer.from(await r.arrayBuffer());
    fs.writeFileSync(dest, buf);
    return buf.length > 0;
  } catch { return false; }
}
async function ghSkillTree() {   /* → [{dir, files:[path]}]，失败返回 null */
  let j = await ghApi(`https://api.github.com/repos/${GH_SKILL_REPO}/git/trees/HEAD?recursive=1`);
  if (!j || !Array.isArray(j.tree)) j = await ghApi(`https://api.github.com/repos/${GH_SKILL_REPO}/git/trees/main?recursive=1`);
  if (!j || !Array.isArray(j.tree)) return null;
  const byDir = {};
  for (const t of j.tree) {
    if (t.type !== 'blob' || !t.path.endsWith('/SKILL.md')) continue;
    const dir = t.path.slice(0, t.path.lastIndexOf('/'));
    (byDir[dir] = byDir[dir] || []).push(t.path);
  }
  return byDir;
}
/* 会话卷宗：一行一条 JSON，崩溃安全（append 语义） */
function tlog(who, entry) {
  try {
    fs.mkdirSync(TRANSCRIPTS_DIR, { recursive: true });
    fs.appendFileSync(path.join(TRANSCRIPTS_DIR, safeId(who) + '.jsonl'), JSON.stringify({ ts: Date.now(), ...entry }) + '\n', 'utf8');
  } catch {}
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8');
}

let roster = readJson(AGENTS_FILE, []);          /* [{id,name,role}] */
/* [P9] 会话册：每个对话对象可有多场会话（cur=当前接续的 dsh session；list=全部话头含标题/时间）。
 * 旧格式（logicalId→字符串）读入时自动迁移，旧会话不丢，卷宗阁/话头册均可回看。 */
let sessions = readJson(SESSIONS_FILE, {});
function sessionMeta(id) {
  let v = sessions[id];
  if (typeof v === 'string') v = { cur: v, list: { [v]: { title: '往期会话', createdAt: 0, lastAt: 0 } } };
  if (!v || typeof v !== 'object') v = { cur: null, list: {} };
  if (!v.list || typeof v.list !== 'object') v.list = {};
  sessions[id] = v;
  return v;
}
function sessionRegister(id, sid, title) {   /* dsh 回报 session 事件时登记/续记 */
  const m = sessionMeta(id);
  m.cur = sid;
  const rec = m.list[sid] || (m.list[sid] = { title: '', createdAt: Date.now(), lastAt: 0 });
  if (!rec.title && title) rec.title = String(title).replace(/\s+/g, ' ').slice(0, 30);
  rec.lastAt = Date.now();
  writeJson(SESSIONS_FILE, sessions);
  return rec;
}

/* ---------- [P15] agent 默认工作地点（「agent 在哪块地里干活」） ----------
 * 小白心智：不谈会话归属，只谈 agent 的干活目录。
 *  - 新会话 cwd = agent.ws（默认工作地点，配置卡可改）
 *  - 续聊旧会话 cwd = 该会话当年的目录（wsBySess 记账，工作区跟会话走）
 *  - 换地点时旧地点进 wsHist 履历，随时查看/切回 */
function houseBackyard(id) { return path.join(WORKSPACES_DIR, safeId(id)); }
function agentCwd(a, sid) {
  if (sid && a && a.wsBySess && a.wsBySess[sid]) return a.wsBySess[sid];   /* 旧话头回旧地 */
  if (!a) return stewardCfg.ws || STEWARD_HOME;                            /* 管家（不在名册） */
  if (a.ws) return a.ws;                                                   /* 主人定的默认工作地点 */
  return a.id === 'steward' ? STEWARD_HOME : houseBackyard(a.id);          /* 未设置：小屋=后院，管家=steward-home */
}
/* [P15] 会话补挂进原生工作区账本（dsh web 左侧栏可见；目录没注册成工作区时插件回 attached:false，静默） */
function attachSessionToWorkspace(sid, cwd) {
  fetch(PLUGIN_URL + '/plugins/inkbrook-manor/api/workspaces', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'attach', path: cwd, sid }),
  }).catch(() => {});
}
function rememberSessionCwd(a, sid, cwd) {   /* 会话↔目录记账（a=null 表示管家） */
  if (!sid || !cwd) return;
  const obj = a || stewardCfg;
  if (!obj.wsBySess || typeof obj.wsBySess !== 'object') obj.wsBySess = {};
  if (obj.wsBySess[sid] !== cwd) {
    obj.wsBySess[sid] = cwd;
    /* 同一会话目录不再变，记账条目按需瘦身：每 agent 最多留 40 条 */
    const keys = Object.keys(obj.wsBySess);
    if (keys.length > 40) for (const k of keys.slice(0, keys.length - 40)) delete obj.wsBySess[k];
    writeJson(a ? AGENTS_FILE : STEWARD_FILE, a ? roster : stewardCfg);
  }
  attachSessionToWorkspace(sid, cwd);
}
/* [P15] 启动补挂：把历史会话也挂进原生工作区账本（bridge 直接 spawn dsh，原生不自动归区） */
setTimeout(() => {
  try {
    for (const a of roster) for (const [sid, cwd] of Object.entries(a.wsBySess || {})) attachSessionToWorkspace(sid, cwd);
    for (const [sid, cwd] of Object.entries(stewardCfg.wsBySess || {})) attachSessionToWorkspace(sid, cwd);
  } catch { /* 启动补挂失败不打紧，下轮对话会再挂 */ }
}, 4000);
function setAgentWs(id, wsPath) {            /* 设默认工作地点；旧地点进履历；空串=清空回默认 */
  const raw = String(wsPath || '').trim();
  const isSteward = id === 'steward';
  const obj = isSteward ? stewardCfg : roster.find(x => x.id === safeId(id));
  if (!obj) throw new Error('名册里没有这间屋');
  if (!raw) {                                /* 清空：小屋回后院 / 管家回 bridge 目录 */
    const old = obj.ws;
    if (old) {
      if (!Array.isArray(obj.wsHist)) obj.wsHist = [];
      if (!obj.wsHist.some(h => h.path === old)) obj.wsHist.unshift({ path: old, until: Date.now() });
      obj.wsHist = obj.wsHist.slice(0, 10);
    }
    delete obj.ws;
    writeJson(isSteward ? STEWARD_FILE : AGENTS_FILE, isSteward ? stewardCfg : roster);
    return { ws: '', hist: obj.wsHist || [] };
  }
  const p = path.resolve(raw);
  try { const st = fs.statSync(p); if (!st.isDirectory()) throw new Error('不是目录'); }
  catch (e) {
    if (e.code === 'ENOENT') { try { fs.mkdirSync(p, { recursive: true }); } catch { throw new Error('目录不存在且建不出来：' + p); } }
    else throw new Error('目录不可用：' + (e.message || e));
  }
  const old = obj.ws;
  if (old && old !== p) {
    if (!Array.isArray(obj.wsHist)) obj.wsHist = [];
    if (!obj.wsHist.some(h => h.path === old)) obj.wsHist.unshift({ path: old, until: Date.now() });
    obj.wsHist = obj.wsHist.slice(0, 10);   /* 履历留最近 10 处 */
  }
  if (old === p) { /* 重复设置：只清履历里同路径的旧条目（重新启用） */
    if (Array.isArray(obj.wsHist)) obj.wsHist = obj.wsHist.filter(h => h.path !== p);
  }
  obj.ws = p;
  writeJson(isSteward ? STEWARD_FILE : AGENTS_FILE, isSteward ? stewardCfg : roster);
  return { ws: p, hist: obj.wsHist || [] };
}
/* [P9] 一次性迁移：旧格式（字符串映射）→ 会话册，并把无 sid 的历史条目物化归到旧会话名下。
 * 物化后新开的话头不再误吃旧历史，切回旧话头也能精确看到自己那场的卷宗。 */
(function migrateSessions() {
  let dirty = false;
  for (const id of Object.keys(sessions)) {
    const v = sessions[id];
    if (typeof v !== 'string') continue;
    const sid = v;
    try {
      const f = path.join(TRANSCRIPTS_DIR, safeId(id) + '.jsonl');
      const lines = fs.readFileSync(f, 'utf8').split('\n');
      let changed = false;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].trim()) continue;
        try { const e = JSON.parse(lines[i]); if (!e.sid) { e.sid = sid; lines[i] = JSON.stringify(e); changed = true; } } catch {}
      }
      if (changed) fs.writeFileSync(f, lines.filter(Boolean).join('\n') + '\n', 'utf8');
    } catch {}
    sessions[id] = { cur: sid, list: { [sid]: { title: '往期会话', createdAt: 0, lastAt: Date.now() } } };
    dirty = true;
  }
  if (dirty) writeJson(SESSIONS_FILE, sessions);
})();
let jobs = readJson(JOBS_FILE, { jobs: [] }).jobs || [];   /* 任务台账（旧→新） */
let jobSeq = 1;
function maskKey(k) { k = String(k || '').trim(); return k ? k.slice(0, 5) + '***' + k.slice(-4) : ''; }

/* [P8] 试炼重走：重置标记，之后六试炼只认「重置之后」的新证据（旧功不抹，只重新计功） */
const TRIALS_RESET_FILE = path.join(STATE_DIR, 'trials_reset.json');
function trialsResetTs() { const j = readJson(TRIALS_RESET_FILE, null); return j && j.at ? j.at : 0; }

/* [P5·六期] 新手六试炼进度：全部由 bridge 侧事实信号自动检测 */
function trialsProgress() {
  const rs = trialsResetTs();
  const mt = f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } };
  const bt = f => { try { return fs.statSync(f).birthtimeMs; } catch { return 0; } };
  const readFile = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
  const stewardLog = path.join(TRANSCRIPTS_DIR, 'steward.jsonl');
  /* t1 拜谒墨伯：与管家有过对话（重置后 = steward 卷宗在重置后有更新） */
  const t1 = rs ? mt(stewardLog) > rs : /"t":"user"/.test(readFile(stewardLog));
  /* t2 落成一屋 / t3 授以技能：重置后 = 屋子后院在重置后新落成 / 技能架在重置后有变动 */
  let t2 = false, t3 = false;
  for (const a of roster) {
    if (a.id === 'steward') continue;
    const wd = path.join(WORKSPACES_DIR, safeId(a.id));
    if (rs) {
      if (bt(wd) > rs) t2 = true;
      if (installedSkills(a.id).length > 0 && mt(path.join(wd, '.dsh', 'skills')) > rs) t3 = true;
    } else {
      t2 = true;
      if (installedSkills(a.id).length > 0) t3 = true;
    }
  }
  /* t4 首次派工：有任务跑完（重置后 = finishedAt 晚于重置时刻） */
  const t4 = jobs.some(j => j.status === 'done' && (!rs || (j.finishedAt || 0) > rs));
  let t5 = false;
  try {
    for (const f of fs.readdirSync(TRANSCRIPTS_DIR)) {
      if (f === 'steward.jsonl') continue;
      const full = path.join(TRANSCRIPTS_DIR, f);
      if (/"tools":\[\{/.test(readFile(full)) && (!rs || mt(full) > rs)) { t5 = true; break; }
    }
  } catch {}
  let t6 = false;
  try {
    for (const d of fs.readdirSync(WORKSPACES_DIR)) {
      const dir = path.join(WORKSPACES_DIR, d);
      if (!fs.statSync(dir).isDirectory()) continue;
      let list = []; try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      if (list.some(e => e.isFile() && !e.name.startsWith('AGENTS') && (!rs || (e.name !== 'MEMORY.md' && mt(path.join(dir, e.name)) > rs)))) { t6 = true; break; }
    }
  } catch {}
  const arr = [['t1', t1, '拜谒墨伯'], ['t2', t2, '落成一屋'], ['t3', t3, '授以技能'], ['t4', t4, '首次派工'], ['t5', t5, '观其做工'], ['t6', t6, '开仓取货']];
  return { trials: arr.map(([id, done, name]) => ({ id, done, name })), all: arr.every(x => x[1]), reset: rs || undefined };
}
for (const j of jobs) { const n = parseInt(String(j.id || '').slice(1), 10); if (n >= jobSeq) jobSeq = n + 1; }
/* 服务重启时，把上次没跑完的任务标记为中断 */
for (const j of jobs) {
  if (j.status === 'running' || j.status === 'queued') {
    j.status = 'error'; j.error = '桥接服务重启，任务中断（可 retry 重派）'; j.finishedAt = Date.now();
  }
}
function persistJobs() { try { writeJson(JOBS_FILE, { jobs: jobs.slice(-JOBS_KEEP) }); } catch {} }
function newJob(fields) {
  const job = { id: 'J' + (jobSeq++), kind: 'dispatch', from: 'steward', status: 'queued', createdAt: Date.now(), ...fields };
  jobs.push(job);
  if (jobs.length > JOBS_KEEP + 50) jobs = jobs.slice(-JOBS_KEEP);
  persistJobs();
  return job;
}
function getJob(id) { return jobs.find(j => j.id === id); }

/* ---------- [P7a] 消息匣：主动型 agent —— 任务交差/出岔子/园钟回报时写一封信，游戏侧点亮红点 ---------- */
let mails = readJson(MAIL_FILE, []);
let mailSeq = 1;
function writeMail({ from, title, body, refJob, refAgent }) {
  mails.unshift({
    id: 'M' + (mailSeq++) + '_' + Date.now().toString(36), ts: Date.now(),
    from: from || '庄园', title: String(title || ''), body: String(body || '').slice(0, 500),
    refJob: refJob || null, refAgent: refAgent || null, read: false,
  });
  if (mails.length > 120) mails = mails.slice(0, 120);
  writeJson(MAIL_FILE, mails);
}
/* 派工/园钟任务收尾统一发信（直呼闲聊不算——主人就在对话里看着） */
function mailForJob(job, agentName) {
  if (job.kind !== 'dispatch' && job.kind !== 'clock') return;
  if (job.status === 'done') {
    writeMail({ from: agentName, title: '「' + agentName + '」交差 · ' + job.id, body: job.result || '（无正文）', refJob: job.id, refAgent: job.toAgentId });
  } else if (job.status === 'error') {
    writeMail({ from: '庄园', title: '任务 ' + job.id + '（' + agentName + '）出了岔子', body: job.error || '未知原因', refJob: job.id, refAgent: job.toAgentId });
  }
}

/* ---------- [P7b] 园钟：bridge 常驻进程里的定时任务，到点投递给小屋或墨伯，回报入消息匣 ---------- */
let clocks = readJson(CLOCK_FILE, []);
let clockSeq = 1;
function persistClock() { try { writeJson(CLOCK_FILE, clocks); } catch {} }
function runClockTask(c) {
  const target = (c.to && c.to !== 'steward') ? roster.find(a => a.id === c.to) : null;
  if (target && target.accepts === false) {
    writeMail({ from: '园钟', title: '园钟未响 · ' + (c.name || '定时任务'), body: '「' + target.name + '」休假中，这一班跳过。' });
    return Promise.resolve();
  }
  if (target) { runJob(newJob({ kind: 'clock', from: '园钟', toAgentId: target.id, toName: target.name, task: c.prompt })); return Promise.resolve(); }
  /* 交给墨伯自己办 */
  const job = newJob({ kind: 'clock', from: '园钟', toAgentId: 'steward', toName: '墨伯', task: c.prompt });
  job.status = 'running'; job.startedAt = Date.now(); persistJobs();
  return enqueueFor('steward', () => runDsh({
    logicalId: 'steward', task: stewardTask(c.prompt), jobId: job.id,
    timeoutMs: TIMEOUT_JOB_MS, mode: 'workspace-write', onEvent: () => {},
  })).then(r => {
    job.status = 'done'; job.result = r.text; job.sessionId = sessionMeta('steward').cur || null; job.finishedAt = Date.now();
    tlog('steward', { t: 'agent', text: r.text, tools: r.tools, usage: r.usage, kind: 'job', jobId: job.id, sessionId: r.sessionId, ...(r.sessionId ? { sid: r.sessionId } : {}) });
    writeMail({ from: '墨伯', title: '园钟回报 · ' + (c.name || '定时任务'), body: r.text || '', refJob: job.id, refAgent: 'steward' });
  }).catch(e => {
    job.status = 'error'; job.error = String(e.message || e); job.finishedAt = Date.now();
    writeMail({ from: '园钟', title: '园钟任务失败 · ' + (c.name || '定时任务'), body: String(e.message || e) });
  }).finally(persistJobs);
}
async function checkClocks() {
  const now = new Date();
  let dirty = false;
  for (const c of clocks) {
    if (c.enabled === false) continue;
    let due = false;
    if (c.type === 'daily') {
      const [h, m] = String(c.time || '09:00').split(':').map(Number);
      const cur = now.getHours() * 60 + now.getMinutes();
      due = cur >= h * 60 + m && (!c.lastDay || c.lastDay !== now.toDateString());
      if (due) { c.lastDay = now.toDateString(); dirty = true; }
    } else {
      const min = Math.max(1, parseInt(c.min, 10) || 30);
      due = !c.lastRun || (now.getTime() - c.lastRun >= min * 60000);
      if (due) { c.lastRun = now.getTime(); dirty = true; }
    }
    if (due) { try { await runClockTask(c); } catch {} }
  }
  if (dirty) persistClock();
}
setInterval(() => { checkClocks().catch(() => {}); }, 30000);

function apiKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try { return fs.readFileSync(KEY_FILE, 'utf8').trim() || null; } catch { return null; }
}

/* ---------- 会话队列：按 logicalId 串行，跨 agent 并行 ---------- */
const chains = new Map();   /* logicalId → 最新队列尾 Promise */
function enqueueFor(logicalId, fn) {
  const prev = chains.get(logicalId) || Promise.resolve();
  const p = prev.then(fn, fn);
  chains.set(logicalId, p.catch(() => {}));
  return p;
}

/* 运行中的 dsh 子进程：jobId → child（cancel 用） */
const runningChildren = new Map();

/* [P4a 清点仆役] Windows shell:true 下 child.kill() 只杀 cmd.exe 包装层，
 * 底层 node dsh 进程会残留并继续写会话日志，下次同 session-id 恢复可能撞车。
 * 超时保险丝与撤回都必须整树终止。 */
function killTree(child) {
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch {}
}

/* [P32] 会话写句柄被原生界面占用时，自动改用新话头重试一次 */
function runDsh(opts) {
  return runDshOnce(opts).catch(err => {
    const msg = String(err && err.message || err || '');
    if (!opts.noSession && /already owned by an active write handle|writer-held/.test(msg)) {
      const m = sessionMeta(opts.logicalId);
      if (m.cur) {
        m.cur = null; writeJson(SESSIONS_FILE, sessions);   /* 旧话头留档，不再接续 */
        opts.onEvent && opts.onEvent({ t: 'status', phase: '旧话头被原生界面占用，已改开新话头重试' });
        return runDshOnce({ ...opts, noSession: true });
      }
    }
    throw err;
  });
}
function runDshOnce({ logicalId, task, onEvent, jobId, timeoutMs, mode, cwd, patchFile, addDirs, title, noSession }) {
  return new Promise((resolve, reject) => {
    /* [P4b] --patch 必须在 --profile 之前（实测：放后面会被 headless app 当成自己的参数报 unknown option） */
    const args = [];
    if (patchFile) args.push('--patch', patchFile);
    args.push('--profile', 'headless', '--json',
      '--permission-mode', mode || 'read-only', '--approval-policy', 'never');
    /* [P4c 全园公仓] workspace-write 下追加可写目录（--add-dir 要绝对物理路径，可重复） */
    if ((mode || 'read-only') === 'workspace-write' && Array.isArray(addDirs)) {
      for (const d of addDirs) args.push('--add-dir', d);
    }
    const knownSid = noSession ? null : sessionMeta(logicalId).cur;   /* [P9/P32] 接续当前话头；占用冲突时改开新会话 */
    if (knownSid) args.push('--session-id', knownSid);
    args.push('-');   /* 任务文本走 stdin，避免命令行转义问题 */

    const env = { ...process.env };
    const key = apiKey();
    if (key) env.DEEPSEEK_API_KEY = key;
    /* [P12b] 沙箱只放行后院/公仓写入：npm/npx 默认缓存在 AppData（工作区外）必被 EPERM。
     * 把缓存压进各自 cwd（小屋=后院，管家=bridge 目录），装技能类命令才有机会走通。 */
    env.npm_config_cache = path.join(cwd || STEWARD_HOME, '.npm-cache');
    /* [P11] 便携分发：包内自带 dsh-home（profiles 等）时整体自包含，不读不写测试者机器的 ~/.dsh */
    const vendorDshHome = path.join(__dirname, '..', 'dsh-home');
    if (fs.existsSync(vendorDshHome)) env.DSH_HOME = vendorDshHome;

    /* [P11] 便携分发：优先用包内 vendor/dsh.cmd（完整便携包），否则回退 PATH 里的 dsh */
    const vendorBin = path.join(__dirname, '..', 'vendor', process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
    const bin = (fs.existsSync(vendorBin)) ? vendorBin : (process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
    /* Node≥18.20 Windows 禁止无 shell 直接 spawn .cmd（CVE-2024-27980），必须 shell:true；
     * 参数全为 ASCII token，任务文本走 stdin，无注入面。 */
    const child = spawn(bin, args, { env, cwd: cwd || STEWARD_HOME, windowsHide: true, shell: process.platform === 'win32' });
    /* [P2.4] cwd = 小屋后院：屋规(AGENTS.md)、技能(.dsh/skills) 与产出全部归位到工作区目录 */
    if (jobId) runningChildren.set(jobId, child);

    const timer = setTimeout(() => {
      killTree(child);
      onEvent && onEvent({ t: 'error', msg: 'harness 响应超时（' + Math.round((timeoutMs || TIMEOUT_DIRECT_MS) / 1000) + 's 保险丝）' });
    }, timeoutMs || TIMEOUT_DIRECT_MS);
    let sid = null, finalText = '', errored = false, firstErr = null;
    let thinkText = '';
    const tools = [];               /* [{tool,input,status,result,path,callId}] */
    const toolMap = new Map();      /* callId → tool 记录（tool_result 回填用） */
    const usage = { steps: 0, inTokens: 0, outTokens: 0 };
    let stdoutBuf = '';

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).trim(); stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'session') { sid = ev.sessionId; sessionRegister(logicalId, sid, title); onEvent && onEvent({ t: 'session', sid }); }   /* [P9] 会话册登记 + 上报（前端对齐卷宗） */
        else if (ev.type === 'status') {
          if (ev.usage) {
            usage.steps++; usage.inTokens += ev.usage.inputTokens || 0; usage.outTokens += ev.usage.outputTokens || 0;
            onEvent && onEvent({ t: 'usage', steps: usage.steps, inTokens: usage.inTokens, outTokens: usage.outTokens });
          } else onEvent && onEvent({ t: 'status', phase: ev.phase });
        }
        else if (ev.type === 'thinking') { thinkText += (ev.text || ''); onEvent && onEvent({ t: 'think', text: ev.text || '' }); }
        else if (ev.type === 'tool_call') {
          const tc = { tool: ev.tool || ev.name || '', input: ev.input || {}, status: 'running', callId: ev.callId };
          if (ev.callId) toolMap.set(ev.callId, tc);
          tools.push(tc);
          onEvent && onEvent({ t: 'tool', name: tc.tool, input: tc.input });
        }
        else if (ev.type === 'tool_result') {
          const tc = toolMap.get(ev.callId);
          const result = String(ev.result || '');
          const pm = result.match(/^<path>([\s\S]*?)<\/path>/);   /* dsh 文件工具结果首行带 <path> */
          if (tc) { tc.status = ev.status || 'done'; tc.result = result.slice(0, 800); if (pm) tc.path = pm[1]; }
          onEvent && onEvent({ t: 'toolres', status: ev.status || 'done', tool: tc ? tc.tool : '', path: pm ? pm[1] : null });
        }
        else if (ev.type === 'error') {
          /* [P2.4] dsh 显式 error 事件（如会话 cwd 不匹配、凭据缺失）→ 显式失败，不再静默空回 */
          errored = true;
          firstErr = ev.message || 'harness error';
          /* [P32] 占用冲突由外层 runDsh 换新话头重试，先不把瞬时错误抛给界面 */
          if (!/already owned by an active write handle|writer-held/.test(firstErr)) onEvent && onEvent({ t: 'error', msg: firstErr });
        }
        else if (ev.type === 'final') {
          finalText = ev.text || finalText;
          const err = ev.reason && ev.reason.kind === 'error' ? ev.reason.error : null;
          if (err) { errored = true; firstErr = err.message || JSON.stringify(err); }
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { for (const l of String(chunk).split('\n')) {
      if (l.includes('MISSING_CREDENTIAL')) firstErr = '缺少 DeepSeek API Key：把 key 放到 inkbrook/bridge/key.txt';
      else if (l.includes('already owned by an active write handle')) { errored = true; firstErr = l.trim(); }
    } });
    child.on('error', err => { clearTimeout(timer); if (jobId) runningChildren.delete(jobId); reject(new Error('dsh 启动失败: ' + err.message)); });
    child.on('close', () => {
      clearTimeout(timer);
      if (jobId) runningChildren.delete(jobId);
      if (errored) return reject(new Error(firstErr || 'harness 出错'));
      resolve({ text: finalText, sessionId: sid, thinking: thinkText, tools, usage });
    });

    child.stdin.write(task, 'utf8');
    child.stdin.end();
  });
}

/* ---------- 人设与派工协议 ---------- */
const DISPATCH_RE = /^[⫸»>]{0,2}\s*派工\s*\|(.+?)\|(.+)$/m;

const ST_LABEL = { queued: '候办', running: '办理中', done: '已交差', error: '出错', cancelled: '已撤回' };
function agentBusyMap() {   /* 各屋实时忙闲（庄园现状注入用） */
  const m = new Map();
  for (const j of jobs) if (j.status === 'running' || j.status === 'queued') m.set(j.toAgentId, j);
  return m;
}
/* [P55] 源头解决英文思考：提示词强制 reasoning 用简体中文（只作用本插件发的 dsh 子进程） */
const ZH_THINK_RULE='【语言要求（最高优先级）】思考（reasoning）必须从第一个字起全程使用简体中文，先中文想清楚再输出；不得先用英文推理再翻译，不要在思考里夹英文句子。分析、计划、工具调用前后的推理、错误排查与自我检查一律用简体中文（代码、命令、文件路径、日志原文除外）。最终回复也用简体中文。';
function stewardTask(message) {
  const busy = agentBusyMap();
  const list = roster.length
    ? roster.map(a => {
        let line = `- ${a.name}${a.role ? '｜' + a.role : ''}`;
        if (a.accepts === false) line += '｜（休假中，不接新单）';
        if (busy.has(a.id)) line += '｜【正在办理 ' + busy.get(a.id).id + '】';
        return line;
      }).join('\n')
    : '（庄园还没有小屋。主人需要先建小屋并登记，才有 Agent 可派。）';
  /* [P1.5] 管家任务感知：最近 6 单台账，主人问进度时如实回答 */
  const recent = jobs.slice(-6).reverse().map(j => {
    let line = `- ${j.id}｜${j.toName || '?'}｜${ST_LABEL[j.status] || j.status}｜${String(j.task || '').replace(/\s+/g, '').slice(0, 24)}`;
    if (j.status === 'done' && j.result) line += '｜汇报摘要：' + String(j.result).replace(/\s+/g, '').slice(0, 48);
    if (j.status === 'error' && j.error) line += '｜原因：' + String(j.error).slice(0, 40);
    return line;
  }).join('\n');
  return [
    ZH_THINK_RULE,
    '【身份】你是江南水乡庄园「墨溪别院」的管家，人称墨伯，主人是玩家。你说话简洁文雅、略带古风，但信息准确实用，不啰嗦。',
    /* [P2.4] 职责定位可在管家配置卡修改 */
    '【职责定位】' + (stewardCfg.persona || STEWARD_DEFAULTS.persona),
    ...(stewardCfg.style ? ['【规划偏好（主人亲定，须遵循）】' + stewardCfg.style] : []),
    '【名册】庄园中的工作 Agent 小屋（名字｜职责｜状态）：',
    list,
    '【任务台账】庄园最近的任务（主人问进度/成果时，如实按此回答，不要编造）：',
    recent || '（暂无任务记录）',
    '【派工协议】若主人的请求需要某位 Agent 去做，先简短回应主人，然后在回复最末另起一行，且只输出这一行：',
    '⫸派工|<名册中的小屋名>|<你交代给该 Agent 的任务>',
    '名册里没有合适人选、或人选正在休假时不要派工，直接告诉主人。每次至多派一个。闲聊、问答、本身就该管家做的事，不要派工。',
    capabilityNotes('steward'),   /* [P4b] 本事册 */
    '【墨册】你所在目录的 MEMORY.md 是你的长期记忆。开工先读它；学到对今后管园有用的事（主人偏好、教训、各屋长处），把它补进墨册。',
    '【主人消息】' + message,
  ].join('\n');
}

function agentTask(agent, task) {
  const lines = [
    ZH_THINK_RULE,
    `【身份】你是江南水乡庄园「墨溪别院」中小屋『${agent.name}』里的工作 Agent。职责：${agent.role || ' unspecified'}。直接做事、回答或汇报，简洁实用，可用一点古风语气。`,
  ];
  /* [P2.2] 登记卡"做事风格"：主人给每间屋写的个性，注入人设 */
  if (agent.persona) lines.push('【做事风格（主人亲定，须遵循）】' + agent.persona);
  lines.push(
    /* [P2.4] 小屋 dsh cwd 即后院仓库（屋规 AGENTS.md 与技能 .dsh/skills 也都在这里） */
    '【后院仓库】你当前所在的目录就是你的工作区（后院仓库）。凡是产出文件（报告、清单、整理结果等），一律写到当前目录下（用相对路径），并在汇报结尾列出产出文件名。',
    '【墨册】后院的 MEMORY.md 是你的长期记忆。开工先读它；过程中学到对今后有用的事（主人偏好、教训、约定），交差前补一行进去。',
    capabilityNotes(agent.id),   /* [P4b] 本事册：按天赋动态告知，关掉的本领不吹 */
    '【管家派单】' + task,
  );
  return lines.join('\n');
}

function writeLine(res, obj) { try { res.write(JSON.stringify(obj) + '\n'); } catch {} }

/* ---------- 任务执行器：占 running → dsh → 落盘 ---------- */
function runJob(job) {
  const agent = roster.find(a => a.id === job.toAgentId);
  if (!agent) {
    job.status = 'error'; job.error = '名册中找不到小屋（可能已被拆除）'; job.finishedAt = Date.now(); persistJobs();
    return Promise.resolve();
  }
  job.status = 'running'; job.startedAt = Date.now(); persistJobs();
  ensureWorkdir(agent.id);
  /* [P9] 派单条目归属会话：已有当前话头则直接带 sid；新话头等 dsh 回报后回填（含原始时间） */
  const jobT0 = Date.now();
  const jobUserText = '【管家派单 · ' + job.id + '】' + job.task;
  const sid0 = sessionMeta(agent.id).cur;
  /* [P15] 派工也随工作地点走：新单在 agent.ws 开工，旧话头续单回旧地 */
  const jCwd = agentCwd(agent, sid0);
  if (sid0) rememberSessionCwd(agent, sid0, jCwd);
  let jobUserLogged = false;
  const logJobUser = sid => { if (jobUserLogged) return; jobUserLogged = true; tlog(agent.id, { ts: jobT0, t: 'user', text: jobUserText, kind: 'job', jobId: job.id, ...(sid ? { sid } : {}) }); };
  if (sid0) logJobUser(sid0);
  const p = enqueueFor(agent.id, () => runDsh({
    logicalId: agent.id,
    task: agentTask(agent, job.task),
    title: job.task,
    jobId: job.id,
    timeoutMs: agentTimeoutMs(agent, TIMEOUT_JOB_MS),   /* [P2.4] 每屋可配超时 */
    mode: agentPerm(agent),                             /* [P2.4] 每屋可配权限（读写/只读） */
    patchFile: talentPatchFile(agent.id),               /* [P4b] 天赋下发（性情/家什/法器） */
    addDirs: [ensureCommon()],                          /* [P4c] 公仓直连：跨屋产出直取直放 */
    cwd: jCwd,                                          /* [P15] 工作地点 */
    onEvent: ev => { if (ev.t === 'session') { rememberSessionCwd(agent, ev.sid, jCwd); logJobUser(ev.sid); } },   /* [P9] 新话头回报 sid 即回填派单条目 */
  }));
  return p.then(r => {
    logJobUser(r.sessionId || sid0 || null);
    job.status = 'done'; job.result = r.text; job.sessionId = sessionMeta(agent.id).cur || null; job.finishedAt = Date.now();
    tlog(agent.id, { t: 'agent', text: r.text, thinking: r.thinking, tools: r.tools, usage: r.usage, kind: 'job', jobId: job.id, task: job.task, sessionId: r.sessionId, ...(r.sessionId ? { sid: r.sessionId } : {}) });
    mailForJob(job, agent.name);                        /* [P7a] 交差入消息匣 */
  }).catch(e => {
    if (job.cancelRequested) { job.status = 'cancelled'; }
    else { job.status = 'error'; job.error = String(e.message || e); }
    job.finishedAt = Date.now();
    logJobUser(sid0);
    tlog(agent.id, { t: 'error', msg: String(e.message || e), jobId: job.id, ...(sid0 ? { sid: sid0 } : {}) });
    mailForJob(job, agent.name);                        /* [P7a] 出岔子也报信 */
  }).finally(persistJobs);
}

/* ---------- 管家对话 + 派工编排（派工异步化） ---------- */
async function chatHandler(req, res, body) {
  const { who, message, image } = body || {};
  if ((!message || typeof message !== 'string') && !image) { res.writeHead(400); return res.end('{"t":"error","msg":"missing message"}'); }
  const text = (typeof message === 'string' && message.trim()) ? message.trim() : '（主人没有写字，只发了一张图。请看图说话。）';
  /* [P2.1] 图片消息：落盘 + 注入 read_image 指令（dsh harness 有 read_image 工具，已实测） */
  const img = image ? saveChatImage(who, image) : null;
  const imgNote = img
    ? ('\n【附件截图】主人的消息附了一张图片，已保存为文件：' + img.rel + '。你必须先用 read_image 工具查看这张图片（file_path 传上面的相对路径），看清后再结合消息回答；不要凭空猜测图片内容。')
    : '';
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  if (img) writeLine(res, { t: 'user_img', url: '/api/img?id=' + encodeURIComponent(who === 'steward' ? 'steward' : safeId(who)) + '&name=' + encodeURIComponent(img.name) });

  try {
    if (who === 'steward') {
      /* [P9] 会话归属：已有当前话头 → 立即带 sid 落卷并上报；新话头 → 等 dsh 回报 session 事件再落 */
      const sid0 = sessionMeta('steward').cur;
      let userLogged = false;
      const logUser = sid => { if (userLogged) return; userLogged = true; tlog('steward', { t: 'user', text, img: img ? '/api/img?id=steward&name=' + img.name : undefined, ...(sid ? { sid } : {}) }); };
      if (sid0) { logUser(sid0); writeLine(res, { t: 'sid', sid: sid0 }); }
      /* [P15] 管家工作地点：新会话用默认工作地点，旧话头回旧地；sid 回报即记账 */
      const sCwd = agentCwd(null, sid0);
      if (sid0) rememberSessionCwd(null, sid0, sCwd);
      const r = await enqueueFor('steward', () => runDsh({
        logicalId: 'steward',
        task: stewardTask(text) + imgNote,
        title: text,                                          /* [P9] 新话头标题取首条消息 */
        patchFile: talentPatchFile('steward'),   /* [P4b] 管家也吃天赋 */
        cwd: sCwd,                                            /* [P15] 工作地点 */
        onEvent: ev => {
          if (ev.t === 'session') { rememberSessionCwd(null, ev.sid, sCwd); logUser(ev.sid); writeLine(res, { t: 'sid', sid: ev.sid }); }
          if (ev.t !== 'final') writeLine(res, ev);
        },
      }));
      if (!userLogged) logUser(sid0);   /* dsh 未回报会话（启动即败）兜底：无 sid 落卷 */
      const curSid = sessionMeta('steward').cur || undefined;
      let shown = r.text;
      const m = shown.match(DISPATCH_RE);
      let dispatch = null;
      if (m) {
        dispatch = { name: m[1].trim(), task: m[2].trim() };
        shown = shown.replace(DISPATCH_RE, '').replace(/\n{3,}/g, '\n\n').trim();
      }
      tlog('steward', { t: 'agent', text: shown, thinking: r.thinking, tools: r.tools, usage: r.usage, sessionId: r.sessionId, ...(curSid ? { sid: curSid } : {}) });
      writeLine(res, { t: 'final', text: shown });
      if (dispatch) {
        const agent = roster.find(a => a.name === dispatch.name)
          || roster.find(a => a.name && dispatch.name && a.name.includes(dispatch.name));
        if (!agent) {
          writeLine(res, { t: 'error', msg: `名册里找不到小屋「${dispatch.name}」——先建屋登记，再让管家派工` });
        } else if (agent.accepts === false) {
          writeLine(res, { t: 'error', msg: `「${agent.name}」正在休假（主人登记时不接新单），管家改日再派` });
        } else {
          /* [P1] 派工 = 创建任务入列即返回；执行走后台，游戏侧轮询看进度 */
          const job = newJob({ toAgentId: agent.id, toName: agent.name, task: dispatch.task });
          tlog('steward', { t: 'note', text: '📜 派工 ' + job.id + ' → 「' + agent.name + '」：' + dispatch.task, ...(curSid ? { sid: curSid } : {}) });
          writeLine(res, { t: 'dispatch', name: agent.name, task: dispatch.task, jobId: job.id });
          setTimeout(() => { runJob(job).catch(() => {}); }, 30);
        }
      }
    } else {
      /* 直呼某间小屋（游园 E 键入口）：同步流式对话，也记台账与卷宗 */
      const agent = roster.find(a => a.id === who);
      if (!agent) { writeLine(res, { t: 'error', msg: '这间小屋还没有登记名字，落成登记后才能对话' }); }
      else {
        const job = newJob({ kind: 'direct', from: 'player', toAgentId: agent.id, toName: agent.name, task: text });
        ensureWorkdir(agent.id);
        /* [P9] 同管家分支：会话归属落卷 */
        const sid0 = sessionMeta(agent.id).cur;
        let userLogged = false;
        const logUser = sid => { if (userLogged) return; userLogged = true; tlog(agent.id, { t: 'user', text, img: img ? '/api/img?id=' + safeId(agent.id) + '&name=' + img.name : undefined, kind: 'direct', jobId: job.id, ...(sid ? { sid } : {}) }); };
        if (sid0) { logUser(sid0); writeLine(res, { t: 'sid', sid: sid0 }); }
        writeLine(res, { t: 'agent_start', name: agent.name, id: agent.id, jobId: job.id });
        /* [P15] 小屋工作地点：新会话用默认工作地点（默认=后院），旧话头回旧地 */
        const hCwd = agentCwd(agent, sid0);
        if (sid0) rememberSessionCwd(agent, sid0, hCwd);
        try {
          const r = await enqueueFor(agent.id, () => runDsh({
            logicalId: agent.id,
            task: agentTask(agent, '主人亲自来找你，当面说：' + text) + imgNote,
            title: text,                                      /* [P9] 新话头标题取首条消息 */
            jobId: job.id,
            mode: agentPerm(agent),                             /* [P2.4] 每屋可配权限 */
            patchFile: talentPatchFile(agent.id),               /* [P4b] 天赋下发 */
            addDirs: [ensureCommon()],                          /* [P4c] 公仓直连 */
            cwd: hCwd,                                          /* [P15] 工作地点（默认=后院） */
            onEvent: ev => {
              if (ev.t === 'session') { rememberSessionCwd(agent, ev.sid, hCwd); logUser(ev.sid); writeLine(res, { t: 'sid', sid: ev.sid }); }
              if (ev.t !== 'final') writeLine(res, ev.t === 'text' ? { t: 'agent_text', text: ev.text } : ev);
            },
          }));
          if (!userLogged) logUser(sid0);
          job.status = 'done'; job.result = r.text; job.finishedAt = Date.now();
          const curSid = sessionMeta(agent.id).cur || undefined;
          tlog(agent.id, { t: 'agent', text: r.text, thinking: r.thinking, tools: r.tools, usage: r.usage, kind: 'direct', sessionId: r.sessionId, ...(curSid ? { sid: curSid } : {}) });
          writeLine(res, { t: 'agent_final', text: r.text });
        } catch (e) {
          if (!userLogged) logUser(sid0);
          job.status = job.cancelRequested ? 'cancelled' : 'error';
          job.error = String(e.message || e); job.finishedAt = Date.now();
          tlog(agent.id, { t: 'error', msg: String(e.message || e), ...(sid0 ? { sid: sid0 } : {}) });
          throw e;
        } finally { persistJobs(); }
      }
    }
    writeLine(res, { t: 'done' });
  } catch (err) {
    writeLine(res, { t: 'error', msg: String(err.message || err) });
    writeLine(res, { t: 'done' });
  }
  res.end();
}

/* ---------- HTTP 服务 ---------- */
/* [P16] 原生文件夹选择窗口状态：同一时刻只允许弹一个 */
let folderPickBusy = false;

const server = http.createServer(async (req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  const url = new URL(req.url, 'http://x');
  const jsonRes = obj => { res.writeHead(200, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify(obj)); };

  /* [P3.7] 直接托管 web 前端：游戏与 /api/* 同源，绕开 WorkBuddy 预览代理注入的 CSP
   * （default-src 'self' 会静默阻断跨源 <img>/<video>，导致文件预览全挂而下载正常） */
  const WEB_DIR = path.resolve(__dirname, '..', 'web');
  const WEB_MIMES = { '.html':'text/html; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.mjs':'text/javascript; charset=utf-8', '.css':'text/css; charset=utf-8', '.json':'application/json', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.webp':'image/webp', '.svg':'image/svg+xml', '.glb':'model/gltf-binary', '.gltf':'model/gltf+json', '.bin':'application/octet-stream', '.mp4':'video/mp4', '.webm':'video/webm', '.mp3':'audio/mpeg', '.wav':'audio/wav', '.ico':'image/x-icon', '.wasm':'application/wasm', '.md':'text/markdown; charset=utf-8' };
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/web' || url.pathname === '/web/')) {
    /* 必须跳到 /web/inkbrook-v0.1.html：页面内 lib/assets 全是相对路径，挂在根会 404 */
    res.writeHead(302, { Location: '/web/inkbrook-v0.1.html', ...cors });
    return res.end();
  }
  if (req.method === 'GET' && url.pathname.startsWith('/web/')) {
    const rel = url.pathname.slice(4);
    const full = path.resolve(WEB_DIR, '.' + rel);
    let ok = false, st = null;
    try { st = fs.statSync(full); ok = full.startsWith(WEB_DIR + path.sep) && st.isFile(); } catch {}
    if (!ok) { res.writeHead(404, { ...cors, 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': WEB_MIMES[path.extname(full).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-cache', ...cors });
    fs.createReadStream(full).pipe(res);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/health') {
    return jsonRes({ ok: true, key: !!apiKey(), agents: roster.length, version: 'p2' });
  }
  if (req.method === 'GET' && url.pathname === '/api/roster') {
    return jsonRes({ agents: roster });
  }
  if (req.method === 'GET' && url.pathname === '/api/agents') {
    /* 状态真源：名册 + 实时忙闲（游戏侧灯由此驱动） */
    const running = new Map();   /* agentId → job */
    for (const j of jobs) if (j.status === 'running' || j.status === 'queued') running.set(j.toAgentId, j);
    return jsonRes({ agents: roster.map(a => {
      const j = running.get(a.id);
      return { ...a, busy: !!j, currentJob: j ? { id: j.id, task: j.task, status: j.status } : null };
    }) });
  }
  if (req.method === 'GET' && url.pathname === '/api/jobs') {
    const status = url.searchParams.get('status');
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '50', 10) || 50, 200);
    let list = status ? jobs.filter(j => j.status === status) : jobs.slice();
    list = list.slice(-limit).reverse();   /* 新→旧 */
    return jsonRes({ jobs: list });
  }
  /* [P7a/P7b] 消息匣与园钟读取 */
  if (req.method === 'GET' && url.pathname === '/api/mail') {
    const unread = mails.filter(m => !m.read).length;
    return jsonRes({ mails: mails.slice(0, 60), unread });
  }
  if (req.method === 'GET' && url.pathname === '/api/clock') {
    return jsonRes({ clocks: clocks.slice().reverse() });
  }
  const jm = url.pathname.match(/^\/api\/jobs\/([^/]+)(\/cancel|\/retry)?$/);
  if (jm) {
    const job = getJob(jm[1]);
    if (!job) { res.writeHead(404, cors); return res.end('{"error":"no such job"}'); }
    if (req.method === 'GET') return jsonRes(job);
    if (req.method === 'POST' && jm[2] === '/cancel') {
      if (job.status === 'queued') { job.status = 'cancelled'; job.finishedAt = Date.now(); persistJobs(); return jsonRes({ ok: true, job }); }
      if (job.status === 'running') {
        job.cancelRequested = true;
        const child = runningChildren.get(job.id);
        if (child) { killTree(child); }
        return jsonRes({ ok: true, job, note: '已发送终止信号' });
      }
      return jsonRes({ ok: false, note: '任务已结束（' + job.status + '），无需撤回' });
    }
    if (req.method === 'POST' && jm[2] === '/retry') {
      if (job.status === 'queued' || job.status === 'running') return jsonRes({ ok: false, note: '任务还在进行中' });
      const nj = newJob({ kind: job.kind, from: job.from, toAgentId: job.toAgentId, toName: job.toName, task: job.task });
      setTimeout(() => { runJob(nj).catch(() => {}); }, 30);
      return jsonRes({ ok: true, job: nj });
    }
  }
  const tmm = url.pathname.match(/^\/api\/transcript\/([^/]+)$/);
  if (tmm && req.method === 'GET') {
    const safe = safeId(tmm[1]);
    const limit = Math.min(parseInt(url.searchParams.get('limit') || '300', 10) || 300, 1000);
    const sid = url.searchParams.get('sid') || '';   /* [P9] 按话头过滤 */
    const showHid = url.searchParams.get('hid') === '1';   /* [P10] 已归档条目默认不示人 */
    const entries = [];
    try {
      for (const l of fs.readFileSync(path.join(TRANSCRIPTS_DIR, safe + '.jsonl'), 'utf8').split('\n')) {
        if (!l.trim()) continue;
        try { entries.push(JSON.parse(l)); } catch {}
      }
    } catch {}
    let out = entries;
    if (sid) {
      out = entries.filter(e => e.sid === sid);
      /* [P9] 迁移兜底：切到某话头但其卷宗还没有专属条目时，把无 sid 的旧条目并入展示 */
      if (!out.length) out = entries.filter(e => !e.sid);
    }
    if (!showHid) out = out.filter(e => !e.hid);
    return jsonRes({ who: safe, cur: (sessionMeta(safe).cur || null), entries: out.slice(-limit) });
  }
  /* [P10] 上次说到哪：跨话头找最近一条回复（新话头空卷时给用户一句上下文）；优先取仍在话头册里的会话，已删话头的条目只作展示不可续聊 */
  if (url.pathname === '/api/last_reply' && req.method === 'GET') {
    const id = safeId(url.searchParams.get('id') || '');
    const known = new Set(Object.keys(sessionMeta(id).list));
    let last = null, lastUser = null, lastKnown = null, lastUserKnown = null;
    try {
      for (const l of fs.readFileSync(path.join(TRANSCRIPTS_DIR, id + '.jsonl'), 'utf8').split('\n')) {
        if (!l.trim()) continue;
        try { const e = JSON.parse(l); if (e.hid) continue;
          const inList = e.sid && known.has(e.sid);
          if (e.t === 'agent' && e.text) { last = e; if (inList) lastKnown = e; }
          if (e.t === 'user' && e.text) { lastUser = e; if (inList) lastUserKnown = e; }
        } catch {}
      }
    } catch {}
    const pick = lastKnown || last, pickU = lastUserKnown || lastUser;
    const canResume = !!(pick && pick.sid && known.has(pick.sid));
    return jsonRes({
      id,
      text: pick ? String(pick.text).slice(0, 200) : '',
      ts: pick ? pick.ts : 0,
      sid: canResume ? pick.sid : '',
      user: pickU ? String(pickU.text).slice(0, 120) : '',
    });
  }
  /* [P9] 话头册列表：各话头标题/时间/条数（条数实时数卷宗） */
  if (url.pathname === '/api/sessions' && req.method === 'GET') {
    const id = safeId(url.searchParams.get('id') || '');
    const m = sessionMeta(id);
    let counts = {};
    try {
      for (const l of fs.readFileSync(path.join(TRANSCRIPTS_DIR, id + '.jsonl'), 'utf8').split('\n')) {
        if (!l.trim()) continue;
        try { const e = JSON.parse(l); const k = e.sid || ''; counts[k] = (counts[k] || 0) + 1; } catch {}
      }
    } catch {}
    const list = Object.entries(m.list)
      .map(([sid, r]) => ({ sid, title: r.title || '未命名话头', createdAt: r.createdAt || 0, lastAt: r.lastAt || 0, n: (counts[sid] || 0) + (sid === m.cur ? (counts[''] || 0) : 0) }))   /* [P9] 迁移期：无 sid 旧条目并入当前话头计数 */
      .sort((a, b) => b.lastAt - a.lastAt);
    return jsonRes({ cur: m.cur || null, list, legacyN: counts[''] || 0 });
  }
  /* [P4d 史官誊卷] 官府卷宗对账：dsh 官方会话日志（~/.dsh/sessions，zstd）是权威记录 */
  if (url.pathname === '/api/ledger' && req.method === 'GET') {
    const id = safeId(url.searchParams.get('id') || '');
    const uuid = (sessionMeta(id).cur || '').replace(/^session-/, '');   /* [P9] 当前话头的 dsh 会话全名 */
    const officialLog = uuid ? (() => {
      let dirs = []; try { dirs = fs.readdirSync(DSH_SESSIONS); } catch { return null; }
      for (const d of dirs) {
        const f = path.join(DSH_SESSIONS, d, 'session-' + uuid, 'session.v4.jsonl.zstd');
        try { if (fs.statSync(f).isFile()) return f; } catch {}
      }
      return null;
    })() : null;
    if (!officialLog) return jsonRes({ id, uuid, exists: false });
    try {
      const out = zlib.zstdDecompressSync(fs.readFileSync(officialLog)).toString('utf8');
      const lines = out.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      let tail = '';
      for (let i = lines.length - 1; i >= 0; i--) { const e = lines[i]; if (e.type === 'final' && e.text) { tail = String(e.text); break; } }
      return jsonRes({ id, uuid, exists: true, events: lines.length, createdAt: (lines[0] && lines[0].createdAt) || null, mtime: fs.statSync(officialLog).mtimeMs, tail: tail.slice(-200), file: officialLog });
    } catch (e) { return jsonRes({ id, uuid, exists: true, error: String(e.message || e).slice(0, 100) }); }
  }
  const wmm = url.pathname.match(/^\/api\/workspace\/([^/]+)$/);  if (wmm && req.method === 'GET') {
    const safe = safeId(wmm[1]);
    const dir = safe === 'common' ? ensureCommon() : path.join(WORKSPACES_DIR, safe);   /* [P4c] common=全园公仓 */
    const files = [];
    (function walk(d, rel) {
      let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of list) {
        const rp = path.join(d, e.name), rr = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) walk(rp, rr);
        else { try { const st = fs.statSync(rp); files.push({ path: rr, size: st.size, mtime: st.mtimeMs }); } catch {} }
      }
    })(dir, '');
    files.sort((a, b) => b.mtime - a.mtime);
    return jsonRes({ who: safe, files });
  }
  if (url.pathname === '/api/file' && req.method === 'GET') {
    const safe = safeId(url.searchParams.get('id') || '');
    const rel = url.searchParams.get('path') || '';
    /* [P2.2] 允许的根：agent 工作区 / steward 收件箱 / [P4c] 全园公仓 */
    const roots = [path.resolve(path.join(WORKSPACES_DIR, safe))];
    if (safe === 'steward') roots.push(path.resolve(path.join(INBOX_DIR, 'steward')));
    if (safe === 'common') roots.push(path.resolve(COMMON_DIR));
    let full = null, root = null;
    for (const r0 of roots) {
      const f0 = path.resolve(r0, rel);
      if (f0.startsWith(r0 + path.sep) && fs.existsSync(f0)) { full = f0; root = r0; break; }
    }
    if (!full) { res.writeHead(404, cors); return res.end('no file'); }   /* 路径穿越防护：必须落在允许的根内 */
    let st; try { st = fs.statSync(full); } catch { res.writeHead(404, cors); return res.end('no file'); }
    if (url.searchParams.get('dl') === '1') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="' + encodeURIComponent(path.basename(full)) + '"' });
      fs.createReadStream(full).pipe(res); return;
    }
    /* [P2.3] 媒体文件（图片/视频/音频）：按扩展名给 Content-Type 原样流式返回，游戏侧直接 <img>/<video> 渲染 */
    const MIMES = { '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.gif':'image/gif', '.webp':'image/webp', '.bmp':'image/bmp', '.svg':'image/svg+xml', '.ico':'image/x-icon',
      '.mp4':'video/mp4', '.webm':'video/webm', '.mov':'video/quicktime', '.m4v':'video/mp4', '.mkv':'video/x-matroska',
      '.mp3':'audio/mpeg', '.wav':'audio/wav', '.ogg':'audio/ogg', '.m4a':'audio/mp4', '.flac':'audio/flac' };
    const mime = MIMES[path.extname(full).toLowerCase()];
    if (mime) {
      const hdr = { ...cors, 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': 'no-cache', 'Accept-Ranges': 'none' };
      /* 视频大文件支持 Range（Chromium <video> 会发 Range 请求，不支持也能播但拖动条体验差） */
      const rng = req.headers.range;
      if (rng && /^bytes=\d*-\d*$/.test(rng)) {
        const m = rng.match(/^bytes=(\d*)-(\d*)$/);
        let s = m[1] === '' ? 0 : parseInt(m[1], 10);
        let e = m[2] === '' ? st.size - 1 : Math.min(parseInt(m[2], 10), st.size - 1);
        if (isNaN(s) || s > e || s >= st.size) { res.writeHead(416, { ...cors, 'Content-Range': 'bytes */' + st.size }); return res.end(); }
        res.writeHead(206, { ...hdr, 'Content-Range': 'bytes ' + s + '-' + e + '/' + st.size, 'Content-Length': e - s + 1 });
        fs.createReadStream(full, { start: s, end: e }).pipe(res); return;
      }
      res.writeHead(200, hdr);
      fs.createReadStream(full).pipe(res); return;
    }
    if (st.size > 400 * 1024) return jsonRes({ tooBig: true, size: st.size });
    try { return jsonRes({ path: rel, content: fs.readFileSync(full, 'utf8'), size: st.size, mtime: st.mtimeMs }); }
    catch { res.writeHead(404, cors); return res.end(); }
  }
  if (url.pathname === '/api/library' && req.method === 'GET') {
    /* [P2.2] 藏书楼数据底座：全园产物文件聚合 + 各屋统计（计件账本） */
    const ids = new Set(roster.map(a => safeId(a.id)));
    ids.add('steward');
    const agents = roster.map(a => ({ id: safeId(a.id), name: a.name, role: a.role || '', accepts: a.accepts !== false }));
    const meta = new Map(agents.map(a => [a.id, a]));
    meta.set('steward', { id: 'steward', name: '墨伯 · 管家', role: '规划与分发（不产文件）', accepts: false });
    const out = [];
    for (const id of ids) {
      const m = meta.get(id) || { id, name: id, role: '', accepts: true };
      const dir = id === 'steward' ? path.join(INBOX_DIR, 'steward') : path.join(WORKSPACES_DIR, id);
      const files = [];
      (function walk(d, rel) {
        let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of list) {
          const rp = path.join(d, e.name), rr = rel ? rel + '/' + e.name : e.name;
          if (e.isDirectory()) walk(rp, rr);
          else { try { const st = fs.statSync(rp); files.push({ path: rr, size: st.size, mtime: st.mtimeMs }); } catch {} }
        }
      })(dir, '');
      files.sort((a, b) => b.mtime - a.mtime);
      /* 统计：任务数/成败 + transcript token 合计 */
      const myJobs = jobs.filter(j => j.toAgentId === id || (id === 'steward' && j.from === 'steward' && j.kind !== 'dispatch'));
      const stat = { jobs: myJobs.length, done: myJobs.filter(j => j.status === 'done').length, error: myJobs.filter(j => j.status === 'error').length, files: files.length, bytes: files.reduce((s, f) => s + f.size, 0), tokens: 0 };
      try {
        const tl = fs.readFileSync(path.join(TRANSCRIPTS_DIR, id + '.jsonl'), 'utf8');
        for (const l of tl.split('\n')) {
          if (!l.trim()) continue;
          try { const e = JSON.parse(l); if (e.usage) stat.tokens += (e.usage.inTokens || 0) + (e.usage.outTokens || 0); } catch {}
        }
      } catch {}
      out.push({ ...m, files: files.slice(0, 200), stat });
    }
    out.sort((a, b) => b.stat.jobs - a.stat.jobs);
    return jsonRes({ agents: out, totalJobs: jobs.length });
  }
  /* ---------- [P15] agent 默认工作地点 ---------- */
  if (url.pathname === '/api/agent_ws' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    const obj = id === 'steward' ? stewardCfg : roster.find(x => x.id === safeId(id));
    if (!obj) return jsonRes({ error: 'not found' });
    return jsonRes({
      ok: true, id,
      ws: obj.ws || '',
      hist: Array.isArray(obj.wsHist) ? obj.wsHist : [],
      sessCount: obj.wsBySess ? Object.keys(obj.wsBySess).length : 0,
      def: id === 'steward' ? STEWARD_HOME : houseBackyard(id),   /* 未设置时的默认落点 */
    });
  }
  /* ---------- [P16] 原生文件夹选择对话框：bridge 在用户本机跑，替浏览器弹系统窗口 ----------
   * 浏览器拿不到绝对路径，所以由 bridge 起一个 PowerShell FolderBrowserDialog，
   * 用户在真窗口里选文件夹，路径以 base64 回传（绕开控制台编码坑）。 */
  if (url.pathname === '/api/pick_folder' && req.method === 'GET') {
    if (folderPickBusy) return jsonRes({ ok: false, error: '选择窗口已经开着——请先在里面选完或点取消' });
    folderPickBusy = true;
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$f = New-Object System.Windows.Forms.FolderBrowserDialog",
      "$f.Description = '为 agent 选择工作目录（新目录可点右下角新建）'",
      "$f.ShowNewFolderButton = $true",
      "$o = New-Object System.Windows.Forms.Form",
      "$o.TopMost = $true",
      "$r = $f.ShowDialog($o)",
      "$o.Dispose()",
      "if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $f.SelectedPath) { Write-Output ('OK:' + [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($f.SelectedPath))) } else { Write-Output 'CANCEL' }",
    ].join('; ');
    let answered = false;
    const done = obj => { if (!answered) { answered = true; folderPickBusy = false; jsonRes(obj); } };
    const child = spawn('powershell.exe', ['-NoProfile', '-STA', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} done({ ok: false, error: '选择窗口等了 5 分钟没结果，已收回' }); }, 5 * 60 * 1000);
    child.stdout.on('data', d => { out += d.toString(); });
    child.on('error', e => { clearTimeout(timer); done({ ok: false, error: '弹窗失败：' + String(e.message || e) }); });
    child.on('close', () => {
      clearTimeout(timer);
      const line = (out.split(/\r?\n/).find(s => s.startsWith('OK:') || s.trim() === 'CANCEL') || '').trim();
      if (line.startsWith('OK:')) {
        try { return done({ ok: true, path: Buffer.from(line.slice(3), 'base64').toString('utf8') }); } catch {}
      }
      if (line === 'CANCEL') return done({ ok: true, cancel: true });
      done({ ok: false, error: '选择窗口没有返回路径' });
    });
    return;
  }
  /* ---------- [P2.4] 小屋配置中心 ---------- */
  if (url.pathname === '/api/agent_config' && req.method === 'GET') {
    const id = url.searchParams.get('id') || '';
    if (id === 'steward') return jsonRes({ id: 'steward', steward: true, persona: stewardCfg.persona || STEWARD_DEFAULTS.persona, style: stewardCfg.style || STEWARD_DEFAULTS.style, talent: stewardCfg.talent || {}, talentMeta: { models: TALENT_MODELS, tools: TALENT_TOOLS } });
    const a = roster.find(x => x.id === safeId(id));
    if (!a) return jsonRes({ error: 'not found' });
    return jsonRes({ id: a.id, name: a.name, role: a.role || '', persona: a.persona || '', accepts: a.accepts !== false, perm: agentPerm(a), timeoutMin: parseInt(a.timeoutMin, 10) || 10, talent: a.talent || {}, talentMeta: { models: TALENT_MODELS, tools: TALENT_TOOLS } });
  }
  if (url.pathname === '/api/bridge_config' && req.method === 'GET') {
    const k = apiKey();
    return jsonRes({ hasKey: !!k, masked: maskKey(k) });
  }
  if (url.pathname === '/api/trials' && req.method === 'GET') {
    return jsonRes(trialsProgress());
  }
  /* [P8] 重走六试炼：记下重置时刻，六试炼从此只认此刻之后的新证据（名册/卷宗/产物全不动） */
  if (url.pathname === '/api/trials_reset' && req.method === 'POST') {
    writeJson(TRIALS_RESET_FILE, { at: Date.now() });
    return jsonRes({ ok: true, ...trialsProgress() });
  }
  if (url.pathname === '/api/agents_md' && req.method === 'GET') {
    const id = safeId(url.searchParams.get('id') || '');
    const f = agentsMdPath(id || 'steward');
    try { return jsonRes({ id, content: fs.readFileSync(f, 'utf8'), exists: true }); }
    catch { return jsonRes({ id, content: '', exists: false }); }
  }
  if (url.pathname === '/api/skills' && req.method === 'GET') {
    const id = safeId(url.searchParams.get('agent') || '');
    return jsonRes({ installed: installedSkills(id), library: librarySkills(), bundled: BUNDLED_SKILLS });
  }
  /* [P28/P30] 搜技能：GitHub 开源 SKILL.md + 全园库，支持中文意图与说明匹配 */
  if (url.pathname === '/api/skills/search' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const byDir = await ghSkillTree();
    if (!byDir) return jsonRes({ error: 'GitHub 连不上（检查网络/代理后再试）' });
    const terms = searchTerms(q);
    let skills = Object.keys(byDir).map(d => {
      const name = d.split('/').pop();
      return { repo: GH_SKILL_REPO, dir: d, name, desc: SKILL_ZH[name] || '', source: 'github' };
    });
    /* 全园库现有技能也纳入搜索结果，避免「整理资料」明明库里有却显示没搜到 */
    for (const s of librarySkills()) {
      skills.push({ repo: '', dir: '', dirname: s.dirname, name: s.name, desc: s.description || '', source: 'library' });
    }
    if (q) {
      skills = skills.map(s => {
        let score = 0;
        for (const t of terms) {
          if (s.name.toLowerCase().includes(t) || (s.dir || '').toLowerCase().includes(t)) score += 3;
          if ((s.desc || '').toLowerCase().includes(t)) score += 2;
        }
        return { ...s, score };
      }).filter(s => s.score > 0).sort((a, b) => b.score - a.score);
    }
    return jsonRes({ ok: true, source: GH_SKILL_REPO, skills: skills.slice(0, 40) });
  }
  /* [P31] 技能详情：读 SKILL.md 正文（全园库本地读 / GitHub raw 读） */
  if (url.pathname === '/api/skills/detail' && req.method === 'GET') {
    const source = url.searchParams.get('source') || 'github';
    let text = '', name = '';
    if (source === 'library') {
      name = safeSkillName(url.searchParams.get('name') || '');
      if (!name) return jsonRes({ error: '技能名不合法' });
      try { text = fs.readFileSync(path.join(LIBRARY_DIR, name, 'SKILL.md'), 'utf8'); } catch { return jsonRes({ error: '全园库里没有这个技能' }); }
    } else {
      const repo = String(url.searchParams.get('repo') || '');
      const dir = String(url.searchParams.get('dir') || '');
      if (repo !== GH_SKILL_REPO || !dir || dir.includes('..') || !/^[A-Za-z0-9_.\/-]+$/.test(dir)) return jsonRes({ error: '技能路径不合法' });
      name = dir.split('/').pop();
      text = await ghText(`https://raw.githubusercontent.com/${repo}/HEAD/${dir}/SKILL.md`);
      if (!text.trim()) return jsonRes({ error: '读取失败（GitHub 连不上或文件不存在）' });
    }
    const parsed = parseSkillMd(text);
    return jsonRes({ ok: true, name, description: parsed.description, content: parsed.content });
  }
  if (url.pathname === '/api/img' && req.method === 'GET') {
    /* [P2.1] 回显对话图片：只允许 state/inbox 与各 agent 工作区 inbox 目录下的文件 */
    const who = safeId(url.searchParams.get('id') || '');
    const name = String(url.searchParams.get('name') || '');
    if (!/^img-\d+\.(png|jpeg|gif|webp)$/.test(name)) { res.writeHead(403, cors); return res.end('forbidden'); }
    const cands = [path.join(INBOX_DIR, who === 'steward' ? 'steward' : who, name),
                   path.join(WORKSPACES_DIR, who, 'inbox', name)];
    for (const f of cands) {
      try { const st = fs.statSync(f);
        const mime = f.endsWith('.png') ? 'image/png' : f.endsWith('.gif') ? 'image/gif' : f.endsWith('.webp') ? 'image/webp' : 'image/jpeg';
        res.writeHead(200, { ...cors, 'Content-Type': mime, 'Cache-Control': 'max-age=86400' });
        return fs.createReadStream(f).pipe(res);
      } catch {}
    }
    res.writeHead(404, cors); return res.end('no image');
  }
  if (req.method === 'POST' && (url.pathname === '/api/sync' || url.pathname === '/api/chat' || url.pathname === '/api/agent_config' || url.pathname === '/api/agent_ws' || url.pathname === '/api/agents_md' || url.pathname === '/api/new_session' || url.pathname === '/api/session_switch' || url.pathname === '/api/session_delete' || url.pathname === '/api/session_rename' || url.pathname === '/api/transcript_edit' || url.pathname === '/api/delete_agent' || url.pathname === '/api/bridge_config' || url.pathname === '/api/mail_read' || url.pathname === '/api/clock' || url.pathname === '/api/clock_delete' || url.pathname === '/api/clock_toggle' || url.pathname.startsWith('/api/skills/'))) {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 9e6) req.destroy(); });   /* chat 可带图片（base64），上限 9MB */
req.on('end', async () => {
        let json = {}; try { json = JSON.parse(body || '{}'); } catch {}
      if (url.pathname === '/api/sync') {
        /* [P2.4] 按 id 合并：游戏上报的名字/职责/风格/休假为准，bridge 侧保存的 perm/timeoutMin 等配置字段保留 */
        const list = Array.isArray(json.agents) ? json.agents.filter(a => a && a.name) : [];
        /* [P4b] 空名册不许覆盖：另一个浏览器（尤其无痕/headless，localStorage 为空）
         * 开园会把整个名册抹掉——名册一旦空了就保持现状，等真有屋的浏览器来同步 */
        if (!list.length) return jsonRes({ ok: true, n: roster.length, note: '空名册上报，忽略（防止误清）' });
        roster = list.map(a => ({ ...(roster.find(x => x.id === a.id) || {}), ...a }));
        writeJson(AGENTS_FILE, roster);
        for (const a of roster) ensureWorkdir(a.id);   /* 名册登记即开后院仓库 */
        return jsonRes({ ok: true, n: roster.length });
      }
      /* [P2.4] 基本配置写入（小屋 merge 进名册；管家独立存 steward.json） */
      if (url.pathname === '/api/agent_config') {
        const b = json || {};
        if (b.id === 'steward') {
          if (typeof b.persona === 'string') stewardCfg.persona = b.persona.trim() || STEWARD_DEFAULTS.persona;
          if (typeof b.style === 'string') stewardCfg.style = b.style.trim();
          if (b.talent && typeof b.talent === 'object') {   /* [P4b] 天赋：性情/家什/外家法器 */
            const t = stewardCfg.talent = (stewardCfg.talent || {});
            if ('model' in b.talent) t.model = TALENT_MODELS.some(m => m.id === b.talent.model) ? b.talent.model : '';
            if (b.talent.tools && typeof b.talent.tools === 'object') {
              t.tools = { ...(t.tools || {}) };
              for (const tl of TALENT_TOOLS) if (tl.id in b.talent.tools) t.tools[tl.id] = b.talent.tools[tl.id] !== false;
            }
            if ('mcp' in b.talent) t.mcp = (b.talent.mcp && typeof b.talent.mcp === 'object' && !Array.isArray(b.talent.mcp)) ? b.talent.mcp : undefined;
          }
          writeJson(STEWARD_FILE, stewardCfg);
          return jsonRes({ ok: true });
        }
        const a = roster.find(x => x.id === safeId(b.id || ''));
        if (!a) return jsonRes({ error: 'not found' });
        if (typeof b.persona === 'string') a.persona = b.persona.trim();
        if (typeof b.accepts === 'boolean') a.accepts = b.accepts;
        if (b.perm === 'read-only' || b.perm === 'workspace-write') a.perm = b.perm;
        const tn = parseInt(b.timeoutMin, 10); if (tn > 0) a.timeoutMin = tn;
        if (b.talent && typeof b.talent === 'object') {     /* [P4b] 天赋 */
          const t = a.talent = (a.talent || {});
          if ('model' in b.talent) t.model = TALENT_MODELS.some(m => m.id === b.talent.model) ? b.talent.model : '';
          if (b.talent.tools && typeof b.talent.tools === 'object') {
            t.tools = { ...(t.tools || {}) };
            for (const tl of TALENT_TOOLS) if (tl.id in b.talent.tools) t.tools[tl.id] = b.talent.tools[tl.id] !== false;
          }
          if ('mcp' in b.talent) t.mcp = (b.talent.mcp && typeof b.talent.mcp === 'object' && !Array.isArray(b.talent.mcp)) ? b.talent.mcp : undefined;
        }
        writeJson(AGENTS_FILE, roster);
        return jsonRes({ ok: true, agent: a });
      }
      /* [P15] 设默认工作地点：目录不存在则建；旧地点自动进履历 */
      if (url.pathname === '/api/agent_ws') {
        const b = json || {};
        try {
          const r = setAgentWs(b.id || '', b.ws || '');
          return jsonRes({ ok: true, ...r });
        } catch (e) {
          return jsonRes({ ok: false, error: String(e.message || e) });
        }
      }
      /* [P9] 另起话头：只摘掉 cur 指针，旧会话留在话头册（可随时切回去接着聊）；旧卷宗仍在 */
      if (url.pathname === '/api/new_session') {
        const b = json || {};
        const id = safeId(b.id || '');
        if (!id) return jsonRes({ error: 'missing id' });
        sessionMeta(id).cur = null;
        writeJson(SESSIONS_FILE, sessions);
        return jsonRes({ ok: true, note: '下一轮即新话头；旧话头收进话头册，随时可切回' });
      }
      /* [P9] 话头册：列表 / 切换 / 删除 / 重命名 */
      if (url.pathname === '/api/session_switch') {
        const b = json || {};
        const id = safeId(b.id || ''); const sid = String(b.sid || '');
        const m = sessionMeta(id);
        if (!sid || !m.list[sid]) return jsonRes({ error: '话头不存在' });
        m.cur = sid; writeJson(SESSIONS_FILE, sessions);
        return jsonRes({ ok: true, cur: sid, title: m.list[sid].title });
      }
      if (url.pathname === '/api/session_delete') {
        const b = json || {};
        const id = safeId(b.id || ''); const sid = String(b.sid || '');
        const m = sessionMeta(id);
        if (!m.list[sid]) return jsonRes({ error: '话头不存在' });
        delete m.list[sid];
        if (m.cur === sid) m.cur = null;
        writeJson(SESSIONS_FILE, sessions);
        return jsonRes({ ok: true, cur: m.cur });
      }
      if (url.pathname === '/api/session_rename') {
        const b = json || {};
        const id = safeId(b.id || ''); const sid = String(b.sid || '');
        const t = String(b.title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        const m = sessionMeta(id);
        if (!m.list[sid]) return jsonRes({ error: '话头不存在' });
        if (t) m.list[sid].title = t;
        writeJson(SESSIONS_FILE, sessions);
        return jsonRes({ ok: true, title: m.list[sid].title });
      }
      /* [P10] 卷宗条目管理：按 ts 删条目（del）/ 归档（hide）/ 取消归档（unhide）；归档=hid 标记，卷宗仍在盘上 */
      if (url.pathname === '/api/transcript_edit') {
        const b = json || {};
        const id = safeId(b.id || ''); if (!id) return jsonRes({ error: 'missing id' });
        const ts = Number(b.ts) || 0;
        const act = b.act;   /* del | hide | unhide */
        if (!['del', 'hide', 'unhide'].includes(act)) return jsonRes({ error: 'bad act' });
        if (!ts && act !== 'hide') return jsonRes({ error: 'missing ts' });   /* hide 允许按 sid 整话头归档 */
        const f = path.join(TRANSCRIPTS_DIR, id + '.jsonl');
        let lines = [];
        try { lines = fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return jsonRes({ error: '卷宗不存在' }); }
        const out = []; let n = 0;
        for (const l of lines) {
          let e; try { e = JSON.parse(l); } catch { continue; }
          const hit = (ts && e.ts === ts && (!b.t || e.t === b.t)) || (!ts && b.sid && act === 'hide' && (e.sid || '') === b.sid);
          if (hit && act === 'del') { n++; continue; }
          if (hit && act === 'hide' && !e.hid) { e.hid = 1; n++; }
          if (hit && act === 'unhide') { if (e.hid) n++; delete e.hid; }
          out.push(JSON.stringify(e));
        }
        if (!n) return jsonRes({ ok: true, n: 0, note: '没有匹配的条目' });
        fs.writeFileSync(f, out.join('\n') + '\n', 'utf8');
        return jsonRes({ ok: true, n });
      }
      /* [P7a] 消息匣：全部已读 */
      if (url.pathname === '/api/mail_read') {
        for (const m of mails) m.read = true;
        writeJson(MAIL_FILE, mails);
        return jsonRes({ ok: true });
      }
      /* [P7b] 园钟：登记 / 删除 / 启停 */
      if (url.pathname === '/api/clock') {
        const b = json || {};
        const prompt = String(b.prompt || '').trim();
        if (!prompt) return jsonRes({ error: '任务内容不能为空' });
        const type = b.type === 'daily' ? 'daily' : 'interval';
        const c = {
          id: 'C' + (clockSeq++) + '_' + Date.now().toString(36),
          name: String(b.name || '').trim().slice(0, 30) || (type === 'daily' ? '每日 ' + (b.time || '09:00') : '每 ' + (parseInt(b.min, 10) || 30) + ' 分钟'),
          prompt: prompt.slice(0, 800), to: safeId(b.to || 'steward'),
          type, min: Math.max(1, parseInt(b.min, 10) || 30), time: /^\d{1,2}:\d{2}$/.test(b.time || '') ? b.time : '09:00',
          enabled: true, createdAt: Date.now(),
        };
        clocks.push(c); persistClock();
        return jsonRes({ ok: true, clock: c });
      }
      if (url.pathname === '/api/clock_delete') {
        const b = json || {};
        clocks = clocks.filter(c => c.id !== b.id); persistClock();
        return jsonRes({ ok: true });
      }
      if (url.pathname === '/api/clock_toggle') {
        const b = json || {};
        const c = clocks.find(x => x.id === b.id);
        if (!c) return jsonRes({ error: '查无此钟' });
        c.enabled = c.enabled === false; persistClock();
        return jsonRes({ ok: true, clock: c });
      }
      /* [P5] 拆屋：名册移除 + 后院删除 + 会话映射清除 + 台账清理（不可恢复） */
      if (url.pathname === '/api/delete_agent') {
        const b = json || {};
        const id = safeId(b.id || '');
        if (!id || id === 'steward') return jsonRes({ error: '拆屋对象不对' });
        if (!roster.some(x => x.id === id)) return jsonRes({ error: '名册里没有这间屋' });
        roster = roster.filter(x => x.id !== id);
        delete sessions[id];
        writeJson(AGENTS_FILE, roster); writeJson(SESSIONS_FILE, sessions);
        try { fs.rmSync(path.join(WORKSPACES_DIR, id), { recursive: true, force: true }); } catch {}
        try { fs.rmSync(path.join(TRANSCRIPTS_DIR, id + '.jsonl'), { force: true }); } catch {}
        jobs = jobs.filter(j => j.toAgentId !== id); persistJobs();
        return jsonRes({ ok: true, note: '屋已拆，后院与记忆一并清空' });
      }
      /* [P5] 园门钥匙：DeepSeek API Key 写 key.txt，脱敏回显 */
      if (url.pathname === '/api/bridge_config') {
        const b = json || {};
        if (typeof b.apiKey === 'string' && b.apiKey.trim().length > 20) {
          fs.writeFileSync(KEY_FILE, b.apiKey.trim(), { encoding: 'utf8', mode: 0o600 });
          try { if (process.platform !== 'win32') fs.chmodSync(KEY_FILE, 0o600); } catch {}
          return jsonRes({ ok: true, masked: maskKey(b.apiKey) });
        }
        return jsonRes({ error: 'key 不像有效的（长度需 > 20）' });
      }
      /* [P2.4] 屋规 AGENTS.md 写入（小屋=后院/AGENTS.md；管家=bridge/AGENTS.md，只对墨伯生效） */
      if (url.pathname === '/api/agents_md') {
        const b = json || {};
        const f = agentsMdPath(safeId(b.id || ''));
        if (typeof b.content !== 'string') return jsonRes({ error: 'missing content' });
        if (b.content.length > AGENTS_MD_MAX) return jsonRes({ error: '屋规过长（上限 200KB）' });
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, b.content.replace(/\r\n/g, '\n'), 'utf8');
        return jsonRes({ ok: true, bytes: Buffer.byteLength(b.content) });
      }
      /* [P2.4] 技能架操作：install / uninstall / create / to_library */
      if (url.pathname.startsWith('/api/skills/')) {
        const b = json || {};
        const op = url.pathname.slice('/api/skills/'.length);
        if (op === 'install') {
          const name = safeSkillName(b.name); const id = safeId(b.agent || '');
          if (!name || !id) return jsonRes({ error: '参数不对' });
          const src = path.join(LIBRARY_DIR, name);
          if (!fs.existsSync(src)) return jsonRes({ error: '全园库里没有这个技能' });
          ensureWorkdir(id);
          const dst = path.join(WORKSPACES_DIR, id, '.dsh', 'skills', name);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.cpSync(src, dst, { recursive: true });
          return jsonRes({ ok: true });
        }
        if (op === 'uninstall') {
          const name = safeSkillName(b.name); const id = safeId(b.agent || '');
          if (!name || !id) return jsonRes({ error: '参数不对' });
          const skillsRoot = path.resolve(path.join(WORKSPACES_DIR, id, '.dsh', 'skills'));
          const dst = path.resolve(path.join(skillsRoot, name));
          if (!dst.startsWith(skillsRoot + path.sep)) return jsonRes({ error: 'forbidden' });   /* 路径穿越防护 */
          fs.rmSync(dst, { recursive: true, force: true });
          return jsonRes({ ok: true });
        }
        if (op === 'create') {
          const name = safeSkillName(b.name);
          const desc = String(b.description || '').slice(0, 300).replace(/\s+/g, ' ').trim();
          const bodyText = String(b.body || '').slice(0, 60000);
          if (!name) return jsonRes({ error: '技能名只能用字母/数字/连字符/下划线' });
          const root = b.target === 'library' ? LIBRARY_DIR : path.join(WORKSPACES_DIR, safeId(b.agent || ''), '.dsh', 'skills');
          if (b.target !== 'library' && !(b.agent && roster.some(x => x.id === safeId(b.agent)))) return jsonRes({ error: 'not found' });
          const dir = path.join(root, name);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'SKILL.md'),
            '---\nname: ' + name + '\ndescription: ' + (desc || '（主人自建技能）') + '\n---\n\n# ' + name + '\n\n' + bodyText, 'utf8');
          return jsonRes({ ok: true });
        }
        /* [P28] 联网取回：把 GitHub 上某个技能目录拉进全园库（之后走正常 install 装） */
        if (op === 'fetch') {
          const repo = String(b.repo || GH_SKILL_REPO);
          const dir = String(b.dir || '');
          if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return jsonRes({ error: 'repo 不对' });
          if (!dir || dir.includes('..')) return jsonRes({ error: 'dir 不对' });
          const byDir = await ghSkillTree();
          const files = byDir && byDir[dir] ? byDir[dir] : null;
          if (!files) return jsonRes({ error: '没拉到这个技能（目录不存在或 GitHub 连不上）' });
          const name = safeSkillName(dir.split('/').pop());
          if (!name) return jsonRes({ error: '技能名不合法' });
          const dstRoot = path.join(LIBRARY_DIR, name);
          fs.mkdirSync(dstRoot, { recursive: true });
          let n = 0;
          for (const fp of files.slice(0, 60)) {
            const rel = fp.slice(dir.length + 1);
            if (!rel || rel.includes('..')) continue;
            const dst = path.join(dstRoot, rel);
            if (!dst.startsWith(dstRoot + path.sep)) continue;
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            if (await ghRaw(`https://raw.githubusercontent.com/${repo}/HEAD/${fp}`, dst)) n++;
          }
          if (!n) { try { fs.rmSync(dstRoot, { recursive: true, force: true }); } catch {} return jsonRes({ error: '文件下载失败（检查网络/代理）' }); }
          return jsonRes({ ok: true, name, files: n });
        }
        if (op === 'to_library') {   /* 屋内已装 → 上架全园库（各屋可复装） */
          const name = safeSkillName(b.name); const id = safeId(b.agent || '');
          if (!name || !id) return jsonRes({ error: '参数不对' });
          const src = path.join(WORKSPACES_DIR, id, '.dsh', 'skills', name);
          if (!fs.existsSync(src)) return jsonRes({ error: '屋里没有这个技能' });
          fs.mkdirSync(LIBRARY_DIR, { recursive: true });
          fs.cpSync(src, path.join(LIBRARY_DIR, name), { recursive: true });
          return jsonRes({ ok: true });
        }
        return jsonRes({ error: 'unknown op' });
      }
      chatHandler(req, res, json);
    });
    return;
  }
  res.writeHead(404, cors); res.end();
});

server.listen(PORT, HOST, () => {
  persistJobs();
  const actualPort = (server.address() && server.address().port) || PORT;
  /* [B] 把实际监听端口写进状态目录：PORT=0 时由 OS 随机分配，宿主插件据此连过来。 */
  try { fs.writeFileSync(path.join(STATE_DIR, 'bridge.port'), String(actualPort), 'utf8'); } catch {}
  console.log(`[inkbrook-bridge] p2 listening on http://${HOST}:${actualPort}  key=${apiKey() ? 'YES' : 'NO'}  agents=${roster.length}  jobs=${jobs.length}`);
});
