#!/usr/bin/env node
/**
 * 智慧树新形态课程知识点掌握度小测验题库抓取脚本（Chrome CDP，并发分片抓取 + 断点续传）。
 *
 * 使用方法：
 * 1. 使用独立配置目录开启 CDP 启动 Chrome，并登录进入工程训练课程页（ai-smart-course-student-pro.zhihuishu.com）。
 * 2. 运行本脚本：
 *    node scripts/scrape-mastery.mjs
 *
 * 可选参数：
 *   --cdp=http://127.0.0.1:9222
 *   --out=raw/mastery-sanitized.json
 *   --concurrency=6
 *   --maxStale=4
 *   --maxDraws=18
 *
 * 输出默认写入 raw/mastery-sanitized.json（已严格脱敏，不包含学生姓名、学号、个人作答记录或 traceId）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function getArg(name, fallback) {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const CDP_HTTP = getArg('cdp', 'http://127.0.0.1:9222');
const OUT_PATH = path.resolve(ROOT, getArg('out', 'raw/mastery-sanitized.json'));
const COURSE_ID = getArg('courseId', '2099757561787400192');
const CLASS_ID = getArg('classId', '345330');
const MAP_UID = getArg('mapUid', '2003411372204437504');
const CONCURRENCY = Math.max(1, Number(getArg('concurrency', '6')));
const MAX_STALE_DRAWS = Number(getArg('maxStale', '6'));
const MAX_DRAWS_PER_NODE = Number(getArg('maxDraws', '28'));
const INCLUDE_EXEMPT = getArg('includeExempt', 'true') !== 'false';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sanitizeQuestion(q) {
  return {
    id: q.id,
    questionType: q.questionType,
    questionTypeName: q.questionTypeName || '',
    content: q.content || '',
    optionDtos: (q.optionDtos || []).map((o) => ({
      id: o.id,
      sort: o.sort,
      content: o.content || '',
      isCorrect: o.isCorrect
    })),
    analysis: q.analysisDto?.analyze || '',
    childQuestionDtos: Array.isArray(q.childQuestionDtos)
      ? q.childQuestionDtos.map((c) => sanitizeQuestion(c))
      : null
  };
}

const hwBankPath = path.join(ROOT, 'data/questions.json');
const hwBank = fs.existsSync(hwBankPath) ? JSON.parse(fs.readFileSync(hwBankPath, 'utf8')) : { questions: [] };
const hwQuestionIds = new Set((hwBank.questions || []).map((q) => String(q.id)));

let existingData = null;
if (fs.existsSync(OUT_PATH)) {
  try {
    existingData = JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
  } catch {
    existingData = null;
  }
}

const questionsById = new Map();
if (existingData && Array.isArray(existingData.questions)) {
  for (const q of existingData.questions) {
    questionsById.set(String(q.id), q);
  }
}

const list = await (await fetch(`${CDP_HTTP}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && t.url.includes('ai-smart-course-student-pro.zhihuishu.com'));
if (!page) {
  console.error('未找到 ai-smart-course-student-pro.zhihuishu.com 标签页，请先登录进入课程页面。');
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});

let idSeq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) {
    const { resolve, reject } = pending.get(m.id);
    pending.delete(m.id);
    if (m.error) reject(new Error(m.error.message));
    else resolve(m.result);
  }
});

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++idSeq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evalAsync(expression) {
  const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (res.exceptionDetails) {
    throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
  }
  return res.result?.value;
}

const initResult = await evalAsync(`(async () => {
  const scripts = Array.from(document.querySelectorAll('script[src]')).map(s => s.getAttribute('src'))
    .concat(performance.getEntriesByType('resource').filter(r => r.name.endsWith('.js')).map(r => new URL(r.name).pathname));
  const idxPath = scripts.find(s => s && /\\/assets\\/index-[^/]+\\.js/.test(s)) || '/assets/index-DL6zr4HY.js';
  const courseUrlPath = scripts.find(s => s && /\\/assets\\/courseUrl-[^/]+\\.js/.test(s)) || '/assets/courseUrl-s2FA5Zp9.js';
  const cMod = await import(courseUrlPath);
  const cApi = cMod.$ || cMod.default || Object.values(cMod).find(v => v && typeof v.courseKnowledgeDic === 'function');
  const iMod = await import(idxPath);
  const eApi = Object.values(iMod).find(v => v && typeof v === 'object' && typeof v.getUserAnswer === 'function' && typeof v.submitAI === 'function');
  if (!cApi || !eApi) throw new Error('Failed to locate courseUrl / index API modules');
  window.__efCApi = cApi;
  window.__efEApi = eApi;
  const dic = await cApi.courseKnowledgeDic({ courseId: ${JSON.stringify(COURSE_ID)}, classId: ${JSON.stringify(CLASS_ID)}, mapUid: ${JSON.stringify(MAP_UID)}, scMapUid: ${JSON.stringify(COURSE_ID)} });
  const nodes = [];
  for (const th of dic?.data?.themeList || []) {
    for (const sub of th.subThemeList || []) {
      for (const k of sub.knowledgeList || []) {
        nodes.push({
          theme: th.themeName,
          subTheme: sub.themeName === 'default' ? '' : sub.themeName,
          knowledgeId: String(k.knowledgeId),
          name: k.knowledgeName,
          freeExam: Number(k.freeExam || 0)
        });
      }
    }
  }
  return { totalNodes: nodes.length, nodes };
})()`);

const allNodes = initResult.nodes;
const targetNodes = INCLUDE_EXEMPT ? allNodes : allNodes.filter((n) => n.freeExam === 0);
console.log(
  `发现 ${allNodes.length} 个知识点（非免考 ${allNodes.filter((n) => n.freeExam === 0).length} / 免考 ${allNodes.filter((n) => n.freeExam === 1).length}），本次扫描 ${targetNodes.length} 个节点（并发=${CONCURRENCY}，maxStale=${MAX_STALE_DRAWS}，maxDraws=${MAX_DRAWS_PER_NODE}）。`
);

const nodeSummaries = new Array(targetNodes.length);
let totalDraws = 0;
let completedCount = 0;

function saveCheckpoint() {
  const payload = {
    meta: {
      courseId: COURSE_ID,
      scrapedAt: new Date().toISOString(),
      totalNodes: allNodes.length,
      nonExemptNodes: allNodes.filter((n) => n.freeExam === 0).length,
      exemptNodesWithQuiz: nodeSummaries.filter((n) => n && n.freeExam === 1 && n.qpNum > 0).length,
      totalUniqueMasteryQuestions: questionsById.size,
      totalDraws
    },
    nodes: nodeSummaries.filter(Boolean),
    questions: [...questionsById.values()]
  };
  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload, null, 2));
}

async function processNode(idx) {
  const node = targetNodes[idx];
  const meta = await evalAsync(`(async () => {
    const cApi = window.__efCApi;
    const [lnq, qp] = await Promise.all([
      cApi.listNodeQuestion({ courseId: ${JSON.stringify(COURSE_ID)}, classId: ${JSON.stringify(CLASS_ID)}, knowledgeId: ${JSON.stringify(node.knowledgeId)} }),
      cApi.startCreatePagerByKenoledgeId({ scMapId: ${JSON.stringify(COURSE_ID)}, courseId: ${JSON.stringify(COURSE_ID)}, classId: ${JSON.stringify(CLASS_ID)}, knowledgeId: ${JSON.stringify(node.knowledgeId)} })
    ]);
    const tagged = (lnq?.data?.questionList || []).map(q => ({ id: String(q.questionId), type: q.questionType }));
    return {
      qpNum: qp?.data?.questionNum || 0,
      examTestId: qp?.data?.examTestId || null,
      paperId: qp?.data?.paperId || null,
      tagged
    };
  })()`);

  const qpNum = meta.qpNum;
  if (qpNum === 0) {
    nodeSummaries[idx] = { ...node, qpNum: 0, collectedInNode: 0, draws: 0, status: 'empty' };
    completedCount++;
    console.log(`[${completedCount}/${targetNodes.length}] ${node.theme} / ${node.name}: qpNum=0 (跳过)`);
    return;
  }

  const taggedObjective = meta.tagged.filter((t) => [1, 2, 3, 14].includes(Number(t.type)));
  const expectedTarget = Math.max(qpNum, 1);
  const seenForNode = new Set();
  for (const t of meta.tagged) {
    if (hwQuestionIds.has(t.id) || questionsById.has(t.id)) {
      seenForNode.add(t.id);
    }
  }

  const allTaggedKnown = taggedObjective.length > 0 && taggedObjective.every((t) => hwQuestionIds.has(t.id) || questionsById.has(t.id));
  if (allTaggedKnown && seenForNode.size >= qpNum) {
    nodeSummaries[idx] = { ...node, qpNum, collectedInNode: seenForNode.size, draws: 0, status: 'already_covered' };
    completedCount++;
    console.log(`[${completedCount}/${targetNodes.length}] ${node.theme} / ${node.name}: ${seenForNode.size}/${qpNum} 已全覆盖 (跳过)`);
    return;
  }

  let draws = 0;
  let staleDraws = 0;
  let newlyAddedGlobal = 0;
  let currentExamTestId = meta.examTestId;
  let currentPaperId = meta.paperId;

  while (draws < MAX_DRAWS_PER_NODE && staleDraws < MAX_STALE_DRAWS) {
    if (seenForNode.size >= expectedTarget && taggedObjective.every((t) => hwQuestionIds.has(t.id) || questionsById.has(t.id))) {
      break;
    }

    const drawRes = await evalAsync(`(async () => {
      const cApi = window.__efCApi;
      const eApi = window.__efEApi;
      const courseId = ${JSON.stringify(COURSE_ID)};
      const classId = ${JSON.stringify(CLASS_ID)};
      const knowledgeId = ${JSON.stringify(node.knowledgeId)};
      let examTestId = ${JSON.stringify(currentExamTestId)};
      let paperId = ${JSON.stringify(currentPaperId)};
      if (!examTestId || !paperId) {
        const qp = await cApi.startCreatePagerByKenoledgeId({ scMapId: courseId, courseId, classId, knowledgeId });
        examTestId = qp?.data?.examTestId;
        paperId = qp?.data?.paperId;
      }
      if (!examTestId || !paperId) return { err: 'no paperId' };
      const op = await eApi.openExam({ examTestId, examPaperId: paperId, courseId });
      if (op?.code !== 0) return { err: 'openExam code=' + op?.code };
      const sub = await eApi.submitAI({ examTestId, examPaperId: paperId, recruitId: courseId, aiKnlowledgeId: knowledgeId });
      if (sub?.code !== 0 && sub?.code !== '0') return { err: 'submitAI code=' + sub?.code };
      const ans = await eApi.getUserAnswer({ userAnswerVo: 0, examPaperId: paperId, knowledgeId, examTestId, scMapId: courseId });
      return { examTestId, paperId, qs: ans?.data?.aiExamQuestionInfo || [] };
    })()`);

    currentExamTestId = null;
    currentPaperId = null;
    draws++;
    totalDraws++;

    if (drawRes.err) {
      staleDraws++;
      await sleep(300);
      continue;
    }

    let newInThisDraw = 0;
    for (const rawQ of drawRes.qs) {
      const qid = String(rawQ.id);
      const wasSeenNode = seenForNode.has(qid);
      seenForNode.add(qid);

      if (!questionsById.has(qid)) {
        const clean = sanitizeQuestion(rawQ);
        clean.nodes = [{ knowledgeId: node.knowledgeId, name: node.name, theme: node.theme, subTheme: node.subTheme }];
        questionsById.set(qid, clean);
        newlyAddedGlobal++;
        newInThisDraw++;
      } else {
        const existing = questionsById.get(qid);
        if (!existing.nodes.some((x) => x.knowledgeId === node.knowledgeId)) {
          existing.nodes.push({ knowledgeId: node.knowledgeId, name: node.name, theme: node.theme, subTheme: node.subTheme });
        }
        if (!wasSeenNode) newInThisDraw++;
      }
    }

    if (newInThisDraw === 0) staleDraws++;
    else staleDraws = 0;

    if (seenForNode.size >= expectedTarget) break;
    await sleep(100);
  }

  nodeSummaries[idx] = {
    ...node,
    qpNum,
    collectedInNode: seenForNode.size,
    newlyAddedGlobal,
    draws,
    status: seenForNode.size >= qpNum ? 'complete' : 'plateau'
  };
  completedCount++;
  console.log(
    `[${completedCount}/${targetNodes.length}] ${node.theme} / ${node.name}: 覆盖 ${seenForNode.size}/${qpNum}（抽卷 ${draws} 次，新增 ${newlyAddedGlobal} 题，累计 ${questionsById.size} 题）`
  );
  if (completedCount % 6 === 0) {
    saveCheckpoint();
  }
}

try {
  let cursor = 0;
  const workers = Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < targetNodes.length) {
      const myIdx = cursor++;
      try {
        await processNode(myIdx);
      } catch (err) {
        completedCount++;
        console.error(`[${completedCount}/${targetNodes.length}] ${targetNodes[myIdx].name} ERROR:`, err.message || err);
      }
    }
  });
  await Promise.all(workers);
  saveCheckpoint();
  console.log(`\n抓取完成！共写入 ${questionsById.size} 道去重掌握度测验题（总抽卷 ${totalDraws} 次）至 ${OUT_PATH}`);
} finally {
  ws.close();
}
