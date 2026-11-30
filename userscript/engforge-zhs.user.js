// ==UserScript==
// @name         EngForge 2026 工程训练智慧树自动答题
// @namespace    https://mjy.js.org/nwafu-engforge-2026/
// @version      2.1.5
// @description  面向西北农林科技大学 2026 年 11 月开展的工程训练智慧树课程：内置全课静态题库（1,088 题覆盖 11 项作业与 91 个知识点），支持一键全自动托管（自动刷必学课 → 章节测验满分连刷 → 补齐剩余掌握度小测验）与跨刷新/重启断点续做。
// @author       majianyu2007
// @homepageURL  https://mjy.js.org/nwafu-engforge-2026/
// @supportURL   https://github.com/majianyu2007/nwafu-engforge-2026/issues
// @updateURL    https://mjy.js.org/nwafu-engforge-2026/userscript/engforge-zhs.meta.js
// @downloadURL  https://mjy.js.org/nwafu-engforge-2026/userscript/engforge-zhs.user.js
// @match        https://examloop.zhihuishu.com/exam/*
// @match        https://ai-smart-course-student-pro.zhihuishu.com/*
// @match        https://studentexamcomh5.zhihuishu.com/studentReviewTestOrExam/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @connect      mjy.js.org
// @run-at       document-idle
// @license      MIT
// ==/UserScript==

(function () {
  'use strict';

  const VERSION = '2.1.5';
  const HW_BANK_URL = 'https://mjy.js.org/nwafu-engforge-2026/data/questions.json';
  const MASTERY_BANK_URL = 'https://mjy.js.org/nwafu-engforge-2026/data/mastery-questions.json';
  const HOMEPAGE_URL = 'https://mjy.js.org/nwafu-engforge-2026/';

  // Zhihuishu BKT mastery model converges around 96%–98% even for 100% correct attempts
  const MASTERY_DONE_THRESHOLD = 95;
  const CHECKPOINT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const AUTO_RESUME_WINDOW_MS = 12 * 60 * 1000;
  const CACHE_TTL_MS = 12 * 60 * 60 * 1000;

  const KEYS = {
    hwBankCache: 'engforge_2026_bank_cache_v1',
    masteryBankCache: 'engforge_2026_mastery_bank_cache_v3',
    prefs: 'engforge_2026_prefs_v2',
    pipeline: 'engforge_2026_pipeline_v2',
    noQuizNodes: 'engforge_2026_no_quiz_nodes_v1'
  };

  // Nodes marked freeExam=0 in course catalog yet having qpNum=0 (zero questions on platform, e.g. 机器人编程)
  const KNOWN_EMPTY_MASTERY_NODE_IDS = ['2014181998374383616'];

  const STAGE_LABELS = {
    study: '自动刷课',
    mastery: '掌握度小测',
    homework: '章节测验'
  };

  const pageWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function randomHumanDelay(minMs, maxMs, extraChars = 0, extraBlanks = 0) {
    const lo = Math.max(250, Number(minMs) || 1200);
    const hi = Math.max(lo, Number(maxMs) || lo);
    const u = (Math.random() + Math.random()) / 2;
    const base = lo + (hi - lo) * u;
    const readBonus = Math.min(1400, Math.floor(extraChars / 35) * 180);
    const blankBonus = Math.min(1800, Math.max(0, extraBlanks - 1) * 260);
    return Math.round(base + readBonus + blankBonus);
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ---------- Storage & Unified Checkpoint Pipeline Helpers ----------

  function storeGet(key, fallback = null) {
    try {
      if (typeof GM_getValue === 'function') return GM_getValue(key, fallback);
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function storeSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
      else localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // ignore
    }
  }

  function storeDelete(key) {
    try {
      if (typeof GM_deleteValue === 'function') GM_deleteValue(key);
      else localStorage.removeItem(key);
    } catch {
      // ignore
    }
  }

  function getPrefs() {
    const saved = storeGet(KEYS.prefs, null) || {};
    return {
      stageStudy: saved.stageStudy !== false,
      stageMastery: saved.stageMastery !== false,
      stageHomework: saved.stageHomework !== false,
      videoSpeed: [1.0, 1.25, 1.5].includes(Number(saved.videoSpeed)) ? Number(saved.videoSpeed) : 1.5,
      hwPreset: saved.hwPreset || 'human',
      hwMinSec: Number.isFinite(saved.hwMinSec) ? saved.hwMinSec : 1.5,
      hwMaxSec: Number.isFinite(saved.hwMaxSec) ? saved.hwMaxSec : 3.5,
      hwRestMinSec: Number.isFinite(saved.hwRestMinSec) ? saved.hwRestMinSec : 5,
      hwRestMaxSec: Number.isFinite(saved.hwRestMaxSec) ? saved.hwRestMaxSec : 10,
      hwAutoSubmit: saved.hwAutoSubmit !== false,
      masteryPreset: saved.masteryPreset || 'human',
      masteryMinSec: Number.isFinite(saved.masteryMinSec) ? saved.masteryMinSec : 1.0,
      masteryMaxSec: Number.isFinite(saved.masteryMaxSec) ? saved.masteryMaxSec : 2.4,
      masteryRestMinSec: Number.isFinite(saved.masteryRestMinSec) ? saved.masteryRestMinSec : 3,
      masteryRestMaxSec: Number.isFinite(saved.masteryRestMaxSec) ? saved.masteryRestMaxSec : 6
    };
  }

  function updatePrefs(patch) {
    const next = { ...getPrefs(), ...patch };
    storeSet(KEYS.prefs, next);
    return next;
  }

  function getNoQuizSet(courseId) {
    const all = storeGet(KEYS.noQuizNodes, {}) || {};
    const cid = String(courseId || 'default');
    const saved = Array.isArray(all[cid]) ? all[cid] : [];
    const cleared = Array.isArray(all[`${cid}:cleared`]) ? new Set(all[`${cid}:cleared`]) : new Set();
    const out = new Set();
    for (const id of KNOWN_EMPTY_MASTERY_NODE_IDS) {
      if (!cleared.has(id)) out.add(id);
    }
    for (const k of saved) out.add(k);
    return out;
  }

  function markNodeNoQuiz(courseId, nodeUid, title) {
    const all = storeGet(KEYS.noQuizNodes, {}) || {};
    const cid = String(courseId || 'default');
    const set = new Set(Array.isArray(all[cid]) ? all[cid] : []);
    if (nodeUid) set.add(String(nodeUid));
    if (title) set.add(String(title));
    all[cid] = Array.from(set);
    storeSet(KEYS.noQuizNodes, all);
  }

  function unmarkNodeNoQuiz(courseId, nodeUid, title) {
    const all = storeGet(KEYS.noQuizNodes, {}) || {};
    const cid = String(courseId || 'default');
    let changed = false;
    if (Array.isArray(all[cid])) {
      const next = all[cid].filter((k) => k !== String(nodeUid) && k !== String(title));
      if (next.length !== all[cid].length) {
        all[cid] = next;
        changed = true;
      }
    }
    if (nodeUid && KNOWN_EMPTY_MASTERY_NODE_IDS.includes(String(nodeUid))) {
      const cl = new Set(Array.isArray(all[`${cid}:cleared`]) ? all[`${cid}:cleared`] : []);
      if (!cl.has(String(nodeUid))) {
        cl.add(String(nodeUid));
        all[`${cid}:cleared`] = Array.from(cl);
        changed = true;
      }
    }
    if (changed) storeSet(KEYS.noQuizNodes, all);
  }

  function extractCourseContext() {
    const parts = location.pathname.split('/').filter(Boolean);
    const q = new URLSearchParams(location.search);
    const mapUid = q.get('mapUid') || '';
    if (parts[0] === 'singleCourse' && parts.length >= 4) {
      return { courseId: parts[2], classId: parts[3], mapUid };
    }
    if (parts[0] === 'learnPage' && parts.length >= 4) {
      return { courseId: parts[1], nodeUid: parts[2], classId: parts[3], mapUid };
    }
    if (parts[0] === 'masteryHistory' && parts.length >= 4) {
      return { courseId: parts[1], classId: parts[2], nodeUid: parts[3], mapUid };
    }
    if ((parts[0] === 'point' || parts[0] === 'examPreview') && parts.length >= 6) {
      return { courseId: parts[1], nodeUid: parts[4], classId: parts[5], mapUid };
    }
    return { courseId: '', classId: '', nodeUid: '', mapUid };
  }

  function buildKnowledgeStudyUrl(ctx) {
    if (!ctx?.courseId || !ctx?.classId) return '';
    const qs = ctx.mapUid ? `?mapUid=${encodeURIComponent(ctx.mapUid)}` : '';
    return `https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/knowledgeStudy/${ctx.courseId}/${ctx.classId}${qs}`;
  }

  function buildTaskAndExamUrl(ctx) {
    if (!ctx?.courseId || !ctx?.classId) return '';
    const qs = ctx.mapUid ? `?mapUid=${encodeURIComponent(ctx.mapUid)}` : '';
    return `https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/taskAndExam/${ctx.courseId}/${ctx.classId}${qs}`;
  }

  function buildLearnPageUrl(ctx, nodeUid) {
    if (!ctx?.courseId || !ctx?.classId || !nodeUid) return '';
    const params = new URLSearchParams({ catalogActiveTab: 'personal' });
    if (ctx.mapUid) params.set('mapUid', ctx.mapUid);
    return `https://ai-smart-course-student-pro.zhihuishu.com/learnPage/${ctx.courseId}/${nodeUid}/${ctx.classId}?${params.toString()}`;
  }

  function getPipeline() {
    const p = storeGet(KEYS.pipeline, null);
    if (!p || !Array.isArray(p.stages) || !p.stages.length) return null;
    if (p.updatedAt && Date.now() - p.updatedAt > CHECKPOINT_TTL_MS) {
      storeDelete(KEYS.pipeline);
      return null;
    }
    // If browser was closed and reopened long after a run, safely convert to paused checkpoint so user confirms resume
    if (p.status === 'running' && p.updatedAt && Date.now() - p.updatedAt > AUTO_RESUME_WINDOW_MS) {
      const paused = { ...p, status: 'paused', pauseReason: 'reopened', pauseMessage: '检测到上次意外中断的托管进度，可点击一键续做。' };
      storeSet(KEYS.pipeline, paused);
      return paused;
    }
    return p;
  }

  function getRunningPipeline(expectedStage = null) {
    const p = getPipeline();
    if (!p || p.status !== 'running') return null;
    const curStage = p.stages[p.stageIndex] || '';
    if (expectedStage && curStage !== expectedStage) return null;
    return p;
  }

  function getCurrentStage(p) {
    if (!p || !Array.isArray(p.stages)) return '';
    return p.stages[p.stageIndex] || '';
  }

  function getStageBadgeText(p) {
    if (!p) return '';
    const stage = getCurrentStage(p);
    const label = STAGE_LABELS[stage] || '自动托管';
    return p.stages.length > 1 ? `${p.stageIndex + 1}/${p.stages.length} · ${label}` : label;
  }

  function savePipeline(p) {
    const next = { ...p, updatedAt: Date.now() };
    storeSet(KEYS.pipeline, next);
    return next;
  }

  function pausePipeline(reason = 'user', message = '') {
    const p = getPipeline();
    if (!p || p.status === 'completed') return null;
    return savePipeline({
      ...p,
      status: 'paused',
      pauseReason: reason,
      pauseMessage: message
    });
  }

  function clearPipeline() {
    storeDelete(KEYS.pipeline);
  }

  function completeCurrentStageOrFinish(p) {
    const cleaned = {
      ...p,
      mastery: { ...(p.mastery || {}), tempAnswers: {}, currentNode: null }
    };
    const nextIdx = (cleaned.stageIndex || 0) + 1;
    if (nextIdx >= cleaned.stages.length) {
      return {
        done: true,
        pipeline: savePipeline({
          ...cleaned,
          status: 'completed',
          pauseReason: '',
          pauseMessage: '',
          finishedAt: Date.now()
        })
      };
    }
    return {
      done: false,
      nextStage: cleaned.stages[nextIdx],
      pipeline: savePipeline({
        ...cleaned,
        stageIndex: nextIdx,
        status: 'running',
        pauseReason: '',
        pauseMessage: ''
      })
    };
  }

  function createPipeline({ stages, scope = 'full', ctx, config }) {
    return savePipeline({
      id: `ef_${Date.now()}`,
      status: 'running',
      pauseReason: '',
      pauseMessage: '',
      scope,
      courseId: ctx.courseId || '',
      classId: ctx.classId || '',
      mapUid: ctx.mapUid || '',
      stages,
      stageIndex: 0,
      config,
      study: {
        queue: [],
        completedNodes: [],
        skippedNodes: [],
        retryCount: {},
        currentNodeUid: '',
        currentNodeTitle: '',
        completedResources: 0,
        returnUrl: buildKnowledgeStudyUrl(ctx) || location.href
      },
      mastery: {
        completedNodes: [],
        skippedNodes: [],
        currentNode: null,
        masteryHistoryUrl: '',
        returnUrl: buildKnowledgeStudyUrl(ctx) || location.href,
        tempAnswers: {}
      },
      homework: {
        completedTasks: [],
        failedTasks: [],
        skippedTasks: [],
        currentTask: '',
        phase: 'picking',
        totalHits: 0,
        totalQuestions: 0,
        returnUrl: buildTaskAndExamUrl(ctx) || location.href
      },
      startedAt: Date.now()
    });
  }

  function describeCheckpointSummary(p) {
    if (!p) return '';
    const stage = getCurrentStage(p);
    const label = STAGE_LABELS[stage] || '自动托管';
    const prefix = p.stages.length > 1 ? `阶段 ${p.stageIndex + 1}/${p.stages.length} · ${label}` : label;
    const parts = [];
    if (p.study?.completedNodes?.length) parts.push(`已刷课 ${p.study.completedNodes.length} 节`);
    if (p.homework?.completedTasks?.length) parts.push(`已完成作业 ${p.homework.completedTasks.length} 项`);
    if (p.mastery?.completedNodes?.length) parts.push(`已满掌握度 ${p.mastery.completedNodes.length} 节`);
    return parts.length ? `${prefix}（${parts.join(' · ')}）` : prefix;
  }

  function buildResumeCardHtml(p, resumeBtnId, discardBtnId) {
    const tagMap = { captcha: '待验证', guard: '待核对', error: '已中止', reopened: '上次未完', user: '已暂停' };
    const tag = tagMap[p.pauseReason] || '已暂停';
    return `
      <div class="ef-resume-card">
        <div class="ef-resume-head">
          <span class="ef-resume-title">未完成的托管进度</span>
          <span class="ef-resume-tag">${tag}</span>
        </div>
        <div class="ef-resume-main">${escapeHtml(describeCheckpointSummary(p))}</div>
        ${p.pauseMessage ? `<div class="ef-resume-note">${escapeHtml(p.pauseMessage)}</div>` : ''}
        <div class="ef-actions" style="margin-bottom:0">
          <button class="ef-btn-primary" id="${resumeBtnId}" type="button">继续托管</button>
          <button class="ef-btn-ghost" id="${discardBtnId}" type="button">清除</button>
        </div>
      </div>
    `;
  }

  function navigateToPipelineStage(p) {
    const stage = getCurrentStage(p);
    if (stage === 'study') {
      const nextNode = p.study?.currentNodeUid || p.study?.queue?.[0]?.nodeUid;
      if (nextNode && p.courseId && p.classId) {
        location.href = buildLearnPageUrl(p, nextNode);
        return;
      }
      const ks = buildKnowledgeStudyUrl(p) || p.study?.returnUrl;
      if (ks) location.href = ks;
    } else if (stage === 'mastery') {
      const ks = p.mastery?.returnUrl || buildKnowledgeStudyUrl(p);
      if (ks) location.href = ks;
    } else if (stage === 'homework') {
      const te = buildTaskAndExamUrl(p) || p.homework?.returnUrl;
      if (te) location.href = te;
    }
  }

  // ---------- Safety Watchdog (Never Bypass CAPTCHA / Auth Gates) ----------

  function detectBlockingGate() {
    // Detect slide/click CAPTCHA popups
    const captchaSelectors = [
      '.yidun_popup',
      '.yidun_modal',
      '.geetest_panel',
      '.nc-container',
      'iframe[src*="captcha"]',
      'iframe[src*="yidun"]'
    ];
    for (const sel of captchaSelectors) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null && getComputedStyle(el).display !== 'none') {
        return '检测到图形或滑块验证，已自动暂停并保存进度。请手动完成验证后点击「继续托管」。';
      }
    }
    // Detect visible Element UI auth/habit alert dialogs
    const boxes = Array.from(document.querySelectorAll('.el-message-box__wrapper, .el-dialog__wrapper')).filter(
      (el) => el.offsetParent !== null && getComputedStyle(el).display !== 'none'
    );
    for (const box of boxes) {
      const txt = (box.innerText || '').trim();
      if (/身份认证失败|验证码|拖动滑块|安全验证|学习习惯|登录已过期|重新登录/.test(txt)) {
        return '检测到平台安全校验或身份确认弹窗，已自动暂停。处理完成后点击「继续托管」即可续跑。';
      }
    }
    return null;
  }

  // ---------- Text Normalization & Matching (aligned with OCS core resolvers) ----------

  function normalizeText(str) {
    return String(str || '')
      .replace(/https?:\/\/\S+/gi, '')
      .replace(/\[图片\d+\]/g, '')
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, '');
  }

  function stripLeadingNumber(normStr) {
    return normStr.replace(/^\d+/, '');
  }

  function removeOptionPrefix(str) {
    return String(str || '')
      .trim()
      .replace(/^[A-Z][\s.、)）:：]+/, '')
      .replace(/^[A-Z](?=[\u4e00-\u9fff])/, '')
      .trim();
  }

  function bigrams(str) {
    const map = new Map();
    for (let i = 0; i < str.length - 1; i++) {
      const g = str.slice(i, i + 2);
      map.set(g, (map.get(g) || 0) + 1);
    }
    return map;
  }

  function diceSimilarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const am = bigrams(a);
    const bm = bigrams(b);
    let hits = 0;
    for (const [g, count] of am) {
      const bc = bm.get(g);
      if (bc) hits += count < bc ? count : bc;
    }
    return (2 * hits) / (a.length + b.length - 2);
  }

  function extractElementText(root) {
    if (!root) return '';
    const parts = [];
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.textContent || '');
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      if (el.tagName === 'IMG') {
        if (el.src) parts.push(` ${el.src} `);
        return;
      }
      if (el.tagName === 'BR') {
        parts.push('\n');
        return;
      }
      try {
        if (el.isConnected && getComputedStyle(el).display === 'none') return;
      } catch {
        // ignore
      }
      for (const child of el.childNodes) walk(child);
    };
    walk(root);
    return parts.join('').replace(/\s+/g, ' ').trim();
  }

  const CORRECT_WORDS = new Set([
    '是', '对', '正确', '确定', '√', '对的', '是的', '正确的', 'true', 't', 'yes', '1'
  ]);
  const INCORRECT_WORDS = new Set([
    '非', '否', '错', '错误', '×', 'x', '错的', '不对', '不正确的', '不正确', '不是', '不是的', 'false', 'f', 'no', '0'
  ]);

  function judgePolarity(text) {
    const cleaned = removeOptionPrefix(text)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}√×]/gu, '');
    if (CORRECT_WORDS.has(cleaned)) return 'true';
    if (INCORRECT_WORDS.has(cleaned)) return 'false';
    return null;
  }

  const nativeInputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  const nativeTextareaSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;

  function setInputValue(input, value, { triggerKeyup = true, blurAfter = false } = {}) {
    const str = String(value ?? '');
    try { input.focus(); } catch {}
    const setter = input.tagName === 'TEXTAREA' ? nativeTextareaSetter : nativeInputSetter;
    if (setter) setter.call(input, str);
    else input.value = str;
    try {
      Reflect.set(input, 'composing', false);
      Reflect.set(input, 'composition', true);
    } catch {
      // ignore
    }
    try {
      input.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, data: str, inputType: 'insertText' }));
    } catch {
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    input.dispatchEvent(new Event('change', { bubbles: true }));
    if (triggerKeyup) {
      const lastChar = str.slice(-1) || 'a';
      const keyOpts = { bubbles: true, cancelable: true, key: lastChar, keyCode: 65, which: 65 };
      try {
        input.dispatchEvent(new KeyboardEvent('keydown', keyOpts));
        input.dispatchEvent(new KeyboardEvent('keyup', keyOpts));
      } catch {
        input.dispatchEvent(new Event('keyup', { bubbles: true }));
      }
    }
    if (blurAfter) {
      try { input.dispatchEvent(new FocusEvent('blur', { bubbles: true })); } catch {}
      try { input.blur(); } catch {}
    }
  }

  function cleanOptionExact(text) {
    return removeOptionPrefix(String(text || ''))
      .normalize('NFKC')
      .replace(/\u00a0/g, ' ')
      .replace(/\s+/g, ' ')
      .toLowerCase()
      .trim();
  }

  function matchChoiceOptionIndices(answers, optionTexts) {
    const exactOpts = optionTexts.map((t) => cleanOptionExact(t));
    const normOpts = optionTexts.map((t) => normalizeText(removeOptionPrefix(t)));
    const matched = new Set();

    for (const rawAns of answers || []) {
      const exactAns = cleanOptionExact(rawAns);
      if (!exactAns) continue;
      // 1. Exact match preserving decimal points (e.g. 1.06μm vs 10.6μm), units and signs
      const exactIdx = exactOpts.findIndex((o) => o && o === exactAns);
      if (exactIdx !== -1) {
        matched.add(exactIdx);
        continue;
      }

      // 2. Punctuation-stripped normalized exact match
      const normAns = normalizeText(removeOptionPrefix(rawAns));
      if (!normAns) continue;
      const normIdx = normOpts.findIndex((o) => o && o === normAns);
      if (normIdx !== -1) {
        matched.add(normIdx);
        continue;
      }

      // 3. Fuzzy Dice similarity fallback
      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < normOpts.length; i++) {
        if (!normOpts[i]) continue;
        const sc = diceSimilarity(normAns, normOpts[i]);
        if (sc > bestScore) {
          bestScore = sc;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1 && bestScore > 0.6) matched.add(bestIdx);
    }
    return Array.from(matched);
  }

  // ---------- Static Question Banks Loader (Homework 297 + Mastery 984 = 1,088 Unique) ----------

  let indexedHwBank = [];
  let indexedMasteryBank = [];

  function indexQuestions(list) {
    return (list || []).map((q) => {
      const norm = normalizeText(q.title);
      return { ...q, _norm: norm, _normNoNum: stripLeadingNumber(norm) };
    });
  }

  function requestJson(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({
          method: 'GET',
          url,
          timeout: 18000,
          onload: (res) => {
            if (res.status >= 200 && res.status < 300) {
              try {
                resolve(JSON.parse(res.responseText));
              } catch (err) {
                reject(err);
              }
            } else {
              reject(new Error(`HTTP ${res.status}`));
            }
          },
          onerror: () => reject(new Error('网络请求失败')),
          ontimeout: () => reject(new Error('题库加载超时'))
        });
      } else {
        fetch(url)
          .then((r) => {
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            return r.json();
          })
          .then(resolve, reject);
      }
    });
  }

  async function loadSingleBank(url, cacheKey, forceRefresh = false) {
    if (!forceRefresh) {
      const cached = storeGet(cacheKey, null);
      if (cached && cached.data && Date.now() - cached.ts < CACHE_TTL_MS) {
        return { source: 'cache', data: cached.data };
      }
    }
    const fetchUrl = forceRefresh ? `${url}?t=${Date.now()}` : url;
    const data = await requestJson(fetchUrl);
    storeSet(cacheKey, { ts: Date.now(), data });
    return { source: 'remote', data };
  }

  async function loadHwBank(forceRefresh = false) {
    const res = await loadSingleBank(HW_BANK_URL, KEYS.hwBankCache, forceRefresh);
    indexedHwBank = indexQuestions(res.data.questions);
    return { count: indexedHwBank.length, source: res.source };
  }

  async function loadAllBanks(forceRefresh = false) {
    const [hwRes, msRes] = await Promise.all([
      loadSingleBank(HW_BANK_URL, KEYS.hwBankCache, forceRefresh).catch(() => null),
      loadSingleBank(MASTERY_BANK_URL, KEYS.masteryBankCache, forceRefresh).catch(() => null)
    ]);
    if (hwRes?.data) indexedHwBank = indexQuestions(hwRes.data.questions);
    if (msRes?.data) indexedMasteryBank = indexQuestions(msRes.data.questions);
    if (!indexedHwBank.length && !indexedMasteryBank.length) {
      throw new Error('静态题库加载失败，请检查网络后重试');
    }
    const uniq = new Set([...indexedHwBank.map((q) => q.id), ...indexedMasteryBank.map((q) => q.id)]);
    return {
      hwCount: indexedHwBank.length,
      masteryCount: indexedMasteryBank.length,
      totalUnique: uniq.size
    };
  }

  function scoreQuestionCandidate(item, rawTitle, ctx = {}) {
    let score = 0;
    if (item.title && rawTitle && item.title.trim() === rawTitle.trim()) {
      score += 30;
    }
    if (ctx.nodeName && (item.node === ctx.nodeName || (Array.isArray(item.nodes) && item.nodes.includes(ctx.nodeName)))) {
      score += 60;
    }
    if (ctx.type && item.type) {
      score += item.type === ctx.type ? 100 : -80;
    }
    if ((ctx.type === 'single' || ctx.type === 'multiple') && Array.isArray(ctx.optionTexts) && ctx.optionTexts.length) {
      const hits = matchChoiceOptionIndices(item.answers || [], ctx.optionTexts);
      if (ctx.type === 'single' && hits.length === 1) score += 200;
      else if (ctx.type === 'multiple' && hits.length > 0) score += 150 + Math.min(50, hits.length * 10);
      else score -= 200;

      if (Array.isArray(item.options) && item.options.length) {
        const domSet = new Set(ctx.optionTexts.map(cleanOptionExact));
        let overlap = 0;
        for (const o of item.options) {
          if (domSet.has(cleanOptionExact(o.text))) overlap++;
        }
        score += (overlap / Math.max(item.options.length, ctx.optionTexts.length)) * 120;
      }
    }
    if (ctx.type === 'completion' && ctx.blankCount) {
      if ((item.answers || []).length === ctx.blankCount) score += 150;
    }
    return score;
  }

  function searchAcrossIndexedLists(lists, rawTitle, minFuzzy = 0.65, ctx = {}) {
    const q = normalizeText(rawTitle);
    if (!q) return null;
    const qNoNum = stripLeadingNumber(q);

    // Collect ALL exact / prefix-stripped matches across all lists and rank with DOM context
    const exactCandidates = [];
    for (let li = 0; li < lists.length; li++) {
      const list = lists[li] || [];
      for (const item of list) {
        if (item._norm === q) {
          exactCandidates.push({
            item,
            score: 1.0,
            strategy: 'exact',
            rank: 1000 - li * 5 + scoreQuestionCandidate(item, rawTitle, ctx)
          });
        } else if (qNoNum.length >= 6 && item._normNoNum === qNoNum) {
          exactCandidates.push({
            item,
            score: 0.99,
            strategy: 'no-prefix',
            rank: 900 - li * 5 + scoreQuestionCandidate(item, rawTitle, ctx)
          });
        }
      }
    }
    if (exactCandidates.length) {
      exactCandidates.sort((a, b) => b.rank - a.rank);
      const best = exactCandidates[0];
      return { item: best.item, score: best.score, strategy: best.strategy };
    }

    // Fuzzy fallback across all lists
    let best = null;
    let bestRank = -Infinity;
    for (let li = 0; li < lists.length; li++) {
      const list = lists[li] || [];
      for (const item of list) {
        const k = item._norm;
        let sim = 0;
        if (q.length >= 8 && (k.includes(q) || q.includes(k))) {
          sim = Math.min(q.length, k.length) / Math.max(q.length, k.length);
        } else {
          sim = diceSimilarity(q, k);
        }
        if (sim >= minFuzzy) {
          const rank = sim * 1000 - li * 5 + scoreQuestionCandidate(item, rawTitle, ctx);
          if (rank > bestRank) {
            bestRank = rank;
            best = { item, score: sim, strategy: 'fuzzy' };
          }
        }
      }
    }
    return best;
  }

  function findHomeworkAnswer(rawTitle, ctx = {}) {
    return searchAcrossIndexedLists([indexedHwBank], rawTitle, 0.65, ctx);
  }

  function findMasteryAnswer(rawTitle, ctx = {}) {
    const p = getPipeline();
    if (p?.mastery?.tempAnswers) {
      const q = normalizeText(rawTitle);
      if (p.mastery.tempAnswers[q]) {
        return { item: p.mastery.tempAnswers[q], score: 1.0, strategy: 'session' };
      }
    }
    if (ctx.questionId) {
      const qid = Number(ctx.questionId);
      const byId = indexedMasteryBank.find((it) => Number(it.id) === qid)
        || indexedHwBank.find((it) => Number(it.id) === qid);
      if (byId) return { item: byId, score: 1.0, strategy: 'id' };
    }
    return searchAcrossIndexedLists([indexedMasteryBank, indexedHwBank], rawTitle, 0.72, ctx);
  }

  // ---------- Unified Apple-Style Draggable Floating HUD ----------

  let hudStylesInjected = false;
  function ensureHudStyles() {
    if (hudStylesInjected || document.getElementById('engforge-hud-style')) return;
    hudStylesInjected = true;
    const style = document.createElement('style');
    style.id = 'engforge-hud-style';
    style.textContent = `
      #engforge-hud {
        position: fixed;
        top: 68px;
        right: 20px;
        width: 336px;
        max-width: calc(100vw - 24px);
        z-index: 999999;
        font-family: "SF Pro Text", "SF Pro SC", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
        color: #1d1d1f;
        background: rgba(255, 255, 255, 0.94);
        -webkit-backdrop-filter: saturate(180%) blur(22px);
        backdrop-filter: saturate(180%) blur(22px);
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 18px;
        overflow: hidden;
        user-select: none;
        box-shadow: 0 14px 38px rgba(0, 0, 0, 0.12), 0 1px 2px rgba(0, 0, 0, 0.04);
        -webkit-font-smoothing: antialiased;
      }
      #engforge-hud.ef-collapsed { width: auto; border-radius: 9999px; }
      #engforge-hud.ef-collapsed .ef-body { display: none; }
      #engforge-hud * { box-sizing: border-box; font-family: inherit; }
      #engforge-hud .ef-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 11px 14px;
        background: rgba(245, 245, 247, 0.88);
        border-bottom: 1px solid rgba(0, 0, 0, 0.06);
        cursor: move;
      }
      #engforge-hud .ef-brand-wrap {
        display: flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
      }
      #engforge-hud.ef-collapsed .ef-header { border-bottom: none; padding: 8px 13px; }
      #engforge-hud .ef-title {
        font-size: 14px;
        font-weight: 600;
        letter-spacing: -0.02em;
        color: #1d1d1f;
      }
      #engforge-hud .ef-badge {
        display: inline-flex;
        align-items: center;
        font-size: 11px;
        line-height: 1.2;
        color: #0066cc;
        background: rgba(0, 113, 227, 0.1);
        padding: 3px 8px;
        border-radius: 9999px;
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      #engforge-hud .ef-badge:empty { display: none; }
      #engforge-hud .ef-toggle {
        background: #ffffff;
        border: 1px solid rgba(0, 0, 0, 0.1);
        border-radius: 9999px;
        color: #424245;
        font-size: 11.5px;
        font-weight: 500;
        line-height: 1.2;
        padding: 4px 10px;
        cursor: pointer;
        flex-shrink: 0;
        transition: transform 0.12s ease, background-color 0.15s ease;
      }
      #engforge-hud .ef-toggle:hover { background: #f5f5f7; }
      #engforge-hud .ef-toggle:active { transform: scale(0.95); }
      #engforge-hud .ef-body { padding: 13px 14px 12px; }
      #engforge-hud .ef-status {
        font-size: 12.5px;
        line-height: 1.5;
        color: #1d1d1f;
        margin-bottom: 10px;
        word-break: break-word;
      }
      #engforge-hud .ef-resume-card {
        background: #f2f7ff;
        border: 1px solid rgba(0, 113, 227, 0.18);
        border-radius: 13px;
        padding: 10px 12px;
        margin-bottom: 10px;
      }
      #engforge-hud .ef-resume-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        margin-bottom: 5px;
      }
      #engforge-hud .ef-resume-title {
        font-size: 12px;
        font-weight: 600;
        color: #0066cc;
      }
      #engforge-hud .ef-resume-tag {
        font-size: 10.5px;
        font-weight: 600;
        color: #0066cc;
        background: rgba(0, 113, 227, 0.12);
        padding: 2px 7px;
        border-radius: 9999px;
      }
      #engforge-hud .ef-resume-main {
        font-size: 12px;
        font-weight: 500;
        line-height: 1.45;
        color: #1d1d1f;
        margin-bottom: 3px;
      }
      #engforge-hud .ef-resume-note {
        font-size: 11.5px;
        line-height: 1.45;
        color: #6e6e73;
        margin-bottom: 9px;
      }
      #engforge-hud .ef-resume-main:last-of-type { margin-bottom: 9px; }
      #engforge-hud .ef-meta {
        font-size: 11.5px;
        color: #6e6e73;
        margin-bottom: 7px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-variant-numeric: tabular-nums;
      }
      #engforge-hud .ef-progress-track {
        height: 4px;
        background: rgba(0, 0, 0, 0.07);
        border-radius: 9999px;
        overflow: hidden;
        margin-bottom: 11px;
      }
      #engforge-hud .ef-progress-bar {
        height: 100%;
        width: 0%;
        background: #0071e3;
        border-radius: 9999px;
        transition: width 0.25s ease;
      }
      #engforge-hud .ef-actions {
        display: flex;
        gap: 8px;
        margin-bottom: 10px;
      }
      #engforge-hud .ef-btn-primary {
        flex: 1;
        background: #0071e3;
        color: #ffffff;
        border: none;
        border-radius: 9999px;
        padding: 8.5px 14px;
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1.3;
        cursor: pointer;
        transition: transform 0.12s ease, opacity 0.15s ease, background-color 0.15s ease;
      }
      #engforge-hud .ef-btn-primary:hover:not(:disabled) { background: #0066cc; }
      #engforge-hud .ef-btn-primary.ef-danger { background: #1d1d1f; }
      #engforge-hud .ef-btn-primary.ef-danger:hover:not(:disabled) { background: #333336; }
      #engforge-hud .ef-btn-primary:active { transform: scale(0.96); }
      #engforge-hud .ef-btn-primary:disabled { opacity: 0.38; cursor: not-allowed; }
      #engforge-hud .ef-btn-secondary {
        background: #ffffff;
        color: #0066cc;
        border: 1px solid rgba(0, 102, 204, 0.45);
        border-radius: 9999px;
        padding: 8px 13px;
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1.3;
        cursor: pointer;
        transition: transform 0.12s ease, opacity 0.15s ease, background-color 0.15s ease;
        white-space: nowrap;
      }
      #engforge-hud .ef-btn-secondary:hover:not(:disabled) { background: rgba(0, 113, 227, 0.06); }
      #engforge-hud .ef-btn-secondary:active { transform: scale(0.96); }
      #engforge-hud .ef-btn-secondary:disabled { opacity: 0.38; cursor: not-allowed; }
      #engforge-hud .ef-btn-ghost {
        background: #ffffff;
        color: #6e6e73;
        border: 1px solid rgba(0, 0, 0, 0.12);
        border-radius: 9999px;
        padding: 8px 13px;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        cursor: pointer;
        white-space: nowrap;
        transition: background-color 0.15s ease;
      }
      #engforge-hud .ef-btn-ghost:hover { background: #f5f5f7; color: #1d1d1f; }
      #engforge-hud .ef-panel {
        background: #f5f5f7;
        border-radius: 13px;
        padding: 9px 12px;
        margin-bottom: 10px;
      }
      #engforge-hud .ef-check-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12.5px;
        color: #1d1d1f;
        padding: 5.5px 0;
        border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        cursor: pointer;
      }
      #engforge-hud .ef-check-row:first-child { padding-top: 2px; }
      #engforge-hud .ef-check-row:last-of-type { border-bottom: none; padding-bottom: 2px; }
      #engforge-hud .ef-check-left {
        display: flex;
        align-items: center;
        gap: 7px;
      }
      #engforge-hud .ef-check-left input { accent-color: #0071e3; margin: 0; }
      #engforge-hud .ef-check-sub { font-size: 11px; color: #6e6e73; font-variant-numeric: tabular-nums; white-space: nowrap; }
      #engforge-hud .ef-tip {
        margin-top: 6px;
        padding-top: 6px;
        border-top: 1px solid rgba(0, 0, 0, 0.05);
        font-size: 11px;
        line-height: 1.4;
        color: #6e6e73;
      }
      #engforge-hud .ef-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
        color: #424245;
        margin-bottom: 7px;
      }
      #engforge-hud .ef-row:last-child { margin-bottom: 0; }
      #engforge-hud select,
      #engforge-hud input[type="number"] {
        font-size: 12px;
        line-height: 1.3;
        color: #1d1d1f;
        background: #ffffff;
        border: 1px solid rgba(0, 0, 0, 0.12);
        border-radius: 8px;
        padding: 4px 8px;
        outline: none;
      }
      #engforge-hud input[type="number"] { width: 52px; text-align: center; }
      #engforge-hud .ef-custom-range { display: flex; align-items: center; gap: 4px; }
      #engforge-hud .ef-consent {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 9px 11px;
        margin-bottom: 10px;
        background: #f5f5f7;
        border-radius: 12px;
        font-size: 11.5px;
        line-height: 1.48;
        color: #424245;
        cursor: pointer;
      }
      #engforge-hud .ef-consent input {
        margin: 2px 0 0;
        accent-color: #0071e3;
        flex-shrink: 0;
      }
      #engforge-hud .ef-pill-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-bottom: 10px;
        max-height: 74px;
        overflow-y: auto;
      }
      #engforge-hud .ef-pill {
        font-size: 11px;
        line-height: 1.3;
        padding: 3px 9px;
        border-radius: 9999px;
        background: rgba(0, 0, 0, 0.05);
        color: #424245;
      }
      #engforge-hud .ef-log {
        max-height: 128px;
        overflow-y: auto;
        background: #f5f5f7;
        border-radius: 12px;
        padding: 8px 10px;
        margin-bottom: 10px;
        font-size: 11.5px;
        line-height: 1.48;
        color: #333333;
      }
      #engforge-hud .ef-log:empty { display: none; }
      #engforge-hud .ef-log-item {
        padding: 3px 0;
        border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        word-break: break-word;
      }
      #engforge-hud .ef-log-item:last-child { border-bottom: none; }
      #engforge-hud .ef-log-ok { color: #1d1d1f; }
      #engforge-hud .ef-log-fail { color: #86868b; }
      #engforge-hud .ef-foot {
        margin-top: 2px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        font-size: 11.5px;
        color: #86868b;
      }
      #engforge-hud .ef-link {
        color: #0066cc;
        text-decoration: none;
        cursor: pointer;
      }
      #engforge-hud .ef-link:hover { text-decoration: underline; }
    `;
    document.head.appendChild(style);
  }

  let hudRoot = null;
  let hudDragWired = false;

  function mountHud(badgeText, bodyHtml) {
    ensureHudStyles();
    if (!hudRoot || !hudRoot.isConnected) {
      hudRoot = document.createElement('div');
      hudRoot.id = 'engforge-hud';
      hudRoot.innerHTML = `
        <div class="ef-header" id="ef-drag-handle">
          <div class="ef-brand-wrap">
            <span class="ef-title">EngForge</span>
            <span class="ef-badge" id="ef-bank-badge"></span>
          </div>
          <button class="ef-toggle" id="ef-collapse-btn" type="button">收起</button>
        </div>
        <div class="ef-body" id="ef-body"></div>
      `;
      document.body.appendChild(hudRoot);
      hudDragWired = false;
    }

    if (!hudDragWired) {
      hudDragWired = true;
      const handle = hudRoot.querySelector('#ef-drag-handle');
      let dragging = false;
      let dx = 0;
      let dy = 0;
      handle.addEventListener('mousedown', (e) => {
        if (e.target.closest('button')) return;
        dragging = true;
        const rect = hudRoot.getBoundingClientRect();
        dx = e.clientX - rect.left;
        dy = e.clientY - rect.top;
        hudRoot.style.right = 'auto';
        hudRoot.style.left = `${rect.left}px`;
        hudRoot.style.top = `${rect.top}px`;
      });
      window.addEventListener('mousemove', (e) => {
        if (!dragging || !hudRoot) return;
        const x = Math.max(8, Math.min(window.innerWidth - 120, e.clientX - dx));
        const y = Math.max(8, Math.min(window.innerHeight - 60, e.clientY - dy));
        hudRoot.style.left = `${x}px`;
        hudRoot.style.top = `${y}px`;
      });
      window.addEventListener('mouseup', () => {
        dragging = false;
      });
      const collapseBtn = hudRoot.querySelector('#ef-collapse-btn');
      collapseBtn.addEventListener('click', () => {
        const collapsed = hudRoot.classList.toggle('ef-collapsed');
        collapseBtn.textContent = collapsed ? '展开' : '收起';
      });
    }

    hudRoot.querySelector('#ef-bank-badge').textContent = badgeText || '';
    const body = hudRoot.querySelector('#ef-body');
    body.innerHTML = bodyHtml;
    return {
      root: hudRoot,
      badge: hudRoot.querySelector('#ef-bank-badge'),
      body,
      q: (sel) => hudRoot.querySelector(sel)
    };
  }

  function unmountHud() {
    if (hudRoot && hudRoot.isConnected) hudRoot.remove();
    hudRoot = null;
    hudDragWired = false;
  }

  function appendHudLog(logBox, text, ok = true) {
    if (!logBox) return;
    if (logBox.children.length === 1 && logBox.textContent.includes('等待操作')) {
      logBox.innerHTML = '';
    }
    const div = document.createElement('div');
    div.className = `ef-log-item ${ok ? 'ef-log-ok' : 'ef-log-fail'}`;
    div.textContent = text;
    logBox.prepend(div);
  }

  async function countdownWithCancel(seconds, isCancelled, onTick) {
    const total = Math.max(1, Math.round(seconds));
    for (let left = total; left > 0; left--) {
      if (isCancelled()) return false;
      onTick(left);
      await sleep(1000);
    }
    return !isCancelled();
  }

  async function waitForSelector(selector, timeoutMs = 15000, predicate = null) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = document.querySelector(selector);
      if (el && (!predicate || predicate(el))) return el;
      await sleep(220);
    }
    return null;
  }

  function clickAndFollowInSameTab(clickTarget, timeoutMs = 12000) {
    return new Promise((resolve) => {
      const origPageOpen = pageWin.open;
      const origWinOpen = window.open;
      let done = false;
      const cleanup = () => {
        if (!done) {
          done = true;
          try { pageWin.open = origPageOpen; } catch {}
          try { if (window !== pageWin) window.open = origWinOpen; } catch {}
        }
      };
      const intercept = function (url) {
        const targetUrl = url ? new URL(String(url), location.href).href : '';
        clearTimeout(timer);
        cleanup();
        if (targetUrl) {
          location.href = targetUrl;
          resolve(targetUrl);
        } else {
          resolve(null);
        }
        return null;
      };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
      try { pageWin.open = intercept; } catch {}
      try { if (window !== pageWin) window.open = intercept; } catch {}
      clickTarget.click();
    });
  }

  function clickSilentlyWithoutPopup(clickTarget) {
    const origOpen = pageWin.open;
    try {
      pageWin.open = () => null;
    } catch {
      // ignore
    }
    try {
      clickTarget.click();
    } finally {
      setTimeout(() => {
        try { pageWin.open = origOpen; } catch {}
      }, 600);
    }
  }

  // =========================================================================
  // PART 1: AUTO-STUDY REQUIRED RESOURCES (刷课进度 0% → 100%)
  // =========================================================================

  function scanKnowledgeStudyNodes() {
    const tops = Array.from(document.querySelectorAll('.item-top'));
    const nodes = [];
    for (const top of tops) {
      const card = top.closest('.item-content') || top.parentElement;
      const titleEl = top.querySelector('.item-title');
      const title = (titleEl?.innerText || '').trim();
      if (!title) continue;
      const nodeUid = card?.getAttribute('knowledgeid') || (card?.id || '').replace(/^knowledgeId-/, '') || '';
      const progEl = top.querySelector('[role="progressbar"]');
      const fullText = (card?.textContent || '').replace(/\s+/g, ' ');
      const studyMatch = fullText.match(/学习进度\s*(\d+)%/);
      const studyPct = studyMatch ? parseInt(studyMatch[1], 10) : 100;
      const exempt = !progEl;
      const mastery = progEl ? (parseInt(progEl.getAttribute('aria-valuenow') || '0', 10) || 0) : null;
      nodes.push({ title, nodeUid, exempt, mastery, studyPct, titleEl, card });
    }
    return nodes;
  }

  function findRequiredResourceSection() {
    const sections = Array.from(document.querySelectorAll('.resources-section'));
    for (const sec of sections) {
      const header = sec.querySelector('.resources-detail-title, .resources-detail-title0');
      if (header && (header.textContent || '').includes('必学资源')) {
        return sec;
      }
    }
    // Fallback for alternate layouts where header is a sibling wrapper
    const titles = Array.from(document.querySelectorAll('.resources-detail-title, .resources-detail-title0'));
    const mustTitle = titles.find((el) => (el.textContent || '').includes('必学资源'));
    return mustTitle ? mustTitle.parentElement : null;
  }

  function scanRequiredResourcesOnLearnPage() {
    const sec = findRequiredResourceSection();
    if (!sec) return [];
    const cards = Array.from(sec.querySelectorAll('[class*="card-container"]'));
    return cards.map((card, idx) => {
      const title = (
        card.querySelector('.common-text') ||
        card.querySelector('.video-title') ||
        card
      ).textContent.replace(/\s+/g, ' ').trim();
      const iconCls = String(card.querySelector('.icon-box')?.className || '');
      const badgeText = Array.from(
        card.querySelectorAll('.finished-icon, [class*="finish"], [class*="complete"], [class*="status"]')
      )
        .map((el) => el.textContent || '')
        .join(' ');
      const finished = badgeText.includes('已完成');
      const isVideo = /\bvideo\b/.test(iconCls);
      const isExternal = /\b(baidu|zhiwang|sougou|zhihu|link|url)\b/.test(iconCls);
      return {
        index: idx,
        key: `${idx}:${title}`,
        title,
        isVideo,
        isExternal,
        finished,
        active: card.classList.contains('active'),
        card
      };
    });
  }

  function applyOfficialVideoSpeed(video, targetRate, useMutedFallback = false) {
    const rate = [1.0, 1.25, 1.5].includes(Number(targetRate)) ? Number(targetRate) : 1.5;
    const clsMap = { 1.5: '.speedTab15', 1.25: '.speedTab10', 1.0: '.speedTab05' };
    const btn = document.querySelector(clsMap[rate]) ||
      Array.from(document.querySelectorAll('.speedTab, [rate]')).find((el) => parseFloat(el.getAttribute('rate')) === rate);
    if (btn) btn.click();
    if (video) {
      try {
        if (useMutedFallback) {
          video.muted = true;
          video.volume = 0;
        } else {
          // Near-zero volume (muted=false) keeps Chrome/Edge from treating the tab as silent and suspending background video playback
          video.muted = false;
          video.volume = 0.0005;
        }
        video.playbackRate = rate;
      } catch {
        // ignore
      }
    }
    return rate;
  }

  function createBackgroundTicker(intervalMs, onTick) {
    // Web Worker timers bypass Chromium's 1-minute background-tab main-thread throttling
    try {
      const code = `setInterval(() => postMessage(1), ${Math.max(250, intervalMs)});`;
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      worker.onmessage = () => onTick();
      return () => {
        try { worker.terminate(); } catch {}
        try { URL.revokeObjectURL(url); } catch {}
      };
    } catch {
      const timer = setInterval(onTick, Math.max(250, intervalMs));
      return () => clearInterval(timer);
    }
  }

  async function tryResumeVideoPlayback(video, rate, stateRef) {
    if (!video || video.ended) return false;
    try {
      if (stateRef.mutedFallback) {
        video.muted = true;
        video.volume = 0;
      } else {
        video.muted = false;
        video.volume = 0.0005;
      }
      if (Math.abs((video.playbackRate || 1) - rate) > 0.05) {
        video.playbackRate = rate;
      }
      if (video.paused) {
        await video.play();
      }
      return true;
    } catch (err) {
      const msg = String(err || '');
      // Autoplay restriction before first user gesture: fall back cleanly to muted playback
      if (!stateRef.mutedFallback && /notallowed|interact|gesture|autoplay/i.test(msg)) {
        stateRef.mutedFallback = true;
        try {
          video.muted = true;
          video.volume = 0;
          await video.play();
          return true;
        } catch {
          // fall through to player API
        }
      }
      try {
        if (typeof pageWin.ablePlayerX === 'function') {
          pageWin.ablePlayerX('videoContStudy')?.play?.();
          return true;
        }
      } catch {
        // ignore
      }
      const playBtn = document.querySelector('.playButton, #playButton');
      if (playBtn) playBtn.click();
      return false;
    }
  }

  async function studyOneVideoResource({ resource, speed, isCancelled, onStatus, onProgress, onLog, onBlocked }) {
    // Wait up to 15s for Ableplayer <video> element with valid src & duration
    let video = null;
    const loadStart = Date.now();
    while (Date.now() - loadStart < 15000) {
      if (isCancelled()) return { ok: false, stopped: true };
      const gate = detectBlockingGate();
      if (gate) { onBlocked(gate); return { ok: false, blocked: true }; }
      const v = document.querySelector('#videoContStudy video, .video-player-wrapper video, video');
      if (v && (v.currentSrc || v.src) && Number.isFinite(v.duration) && v.duration > 0) {
        video = v;
        break;
      }
      await sleep(400);
    }

    if (!video) {
      onLog(`⚠ 视频「${resource.title}」加载超时，跳过该项`, false);
      return { ok: false, skipped: true };
    }

    const playState = { mutedFallback: false };
    const appliedRate = applyOfficialVideoSpeed(video, speed, false);
    if (video.ended || (video.duration > 1 && video.currentTime >= video.duration - 0.5)) {
      try { video.currentTime = 0; } catch {}
    }

    await tryResumeVideoPlayback(video, appliedRate, playState);
    onLog(`▶ 播放必学视频：${resource.title}（${formatDuration(video.duration)} · ${appliedRate}x 后台保活）`, true);

    // Best-effort Screen Wake Lock while visible so laptop doesn't auto-sleep mid-video
    let wakeLock = null;
    const acquireWakeLock = async () => {
      try {
        if (!document.hidden && navigator.wakeLock && !wakeLock) {
          wakeLock = await navigator.wakeLock.request('screen');
          wakeLock.addEventListener('release', () => { wakeLock = null; });
        }
      } catch {
        // ignore unsupported / rejected wake lock
      }
    };
    acquireWakeLock();

    return new Promise((resolve) => {
      let settled = false;
      let completing = false;
      let lastTime = video.currentTime || 0;
      let prevTickAt = Date.now();
      let stalledActiveMs = 0;
      let tickCount = 0;
      let stopTicker = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (stopTicker) try { stopTicker(); } catch {}
        try { video.removeEventListener('pause', onVideoPause); } catch {}
        try { video.removeEventListener('ended', onVideoEnded); } catch {}
        try { video.removeEventListener('stalled', onVideoStalled); } catch {}
        try { document.removeEventListener('visibilitychange', onVisChange); } catch {}
        try { window.removeEventListener('pointerdown', onUserGesture, true); } catch {}
        try { window.removeEventListener('keydown', onUserGesture, true); } catch {}
        try { wakeLock?.release?.(); } catch {}
        wakeLock = null;
        resolve(result);
      };

      const isResourceMarkedFinished = () => {
        const fresh = scanRequiredResourcesOnLearnPage();
        const found = fresh.find((r) => r.key === resource.key);
        return found ? Boolean(found.finished) : null;
      };

      const waitUntilVisibleOrCancelled = () => new Promise((resVis) => {
        if (!document.hidden || settled || isCancelled()) { resVis(); return; }
        let done = false;
        const cleanup = () => {
          if (done) return;
          done = true;
          document.removeEventListener('visibilitychange', onWake);
          clearInterval(chk);
          resVis();
        };
        const onWake = () => { if (!document.hidden) cleanup(); };
        const chk = setInterval(() => {
          if (!document.hidden || settled || isCancelled()) cleanup();
        }, 1000);
        document.addEventListener('visibilitychange', onWake);
      });

      const checkCompleted = async (curVideo) => {
        if (settled || completing) return;
        completing = true;
        if (stopTicker) try { stopTicker(); stopTicker = null; } catch {}
        onProgress(100);
        onStatus(`✓ 「${resource.title}」播放完成，等待平台同步进度…`);
        // Zhihuishu onComplete emits playFinished -> va() async; wait 3.2s for server commit & badge refresh
        await sleep(3200);
        if (settled) return;
        if (isCancelled()) { finish({ ok: false, stopped: true }); return; }

        let marked = isResourceMarkedFinished();
        if (marked === false) {
          // Give one extra 2.4s window in case network refresh is slow
          await sleep(2400);
          if (settled) return;
          if (isCancelled()) { finish({ ok: false, stopped: true }); return; }
          marked = isResourceMarkedFinished();
        }

        if (marked === false) {
          // Video ended in background/lock-screen while Zhihuishu's 10s setReport timer was frozen by OS!
          if (document.hidden) {
            onStatus(`「${resource.title}」播完但锁屏期间平台暂停了计时，解锁屏幕后将自动补播…`);
            onLog(`⚠ 「${resource.title}」锁屏期间播完但计时未满，等待解锁屏幕后自动补播`, false);
            await waitUntilVisibleOrCancelled();
            if (settled) return;
            if (isCancelled()) { finish({ ok: false, stopped: true }); return; }
            await sleep(1200);
            if (isResourceMarkedFinished() === true) {
              finish({ ok: true, verified: true });
              return;
            }
          }
          finish({ ok: false, incompleteAfterEnd: true });
          return;
        }

        finish({ ok: true, verified: marked === true });
        void curVideo;
      };

      // Reactive OCS-style immediate auto-resume whenever browser/player pauses playback
      const onVideoPause = () => {
        if (settled || completing || isCancelled() || video.ended) return;
        const gate = detectBlockingGate();
        if (gate) {
          onBlocked(gate);
          finish({ ok: false, blocked: true });
          return;
        }
        setTimeout(() => {
          if (settled || completing || isCancelled() || video.ended) return;
          const v = document.querySelector('#videoContStudy video, .video-player-wrapper video, video') || video;
          if (v && v.paused && !v.ended) {
            tryResumeVideoPlayback(v, appliedRate, playState);
          }
        }, 350);
      };

      const onVideoEnded = () => {
        checkCompleted(video);
      };

      const onVideoStalled = () => {
        if (settled || completing || isCancelled() || video.ended) return;
        setTimeout(() => {
          if (settled || completing || isCancelled() || video.ended) return;
          tryResumeVideoPlayback(video, appliedRate, playState);
        }, 800);
      };

      const onVisChange = () => {
        if (settled || completing || isCancelled()) return;
        if (!document.hidden) {
          // Returning from OS lock screen or background tab: reset stall timer & re-acquire wake lock
          stalledActiveMs = 0;
          prevTickAt = Date.now();
          acquireWakeLock();
        }
        // Proactively resume after tab switch / unlock in case browser/player paused on blur/visibilitychange
        [300, 1200].forEach((delay) => {
          setTimeout(() => {
            if (settled || completing || isCancelled()) return;
            const v = document.querySelector('#videoContStudy video, .video-player-wrapper video, video') || video;
            if (!v) return;
            if (v.ended || (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime >= v.duration - 0.35)) {
              checkCompleted(v);
            } else if (v.paused) {
              tryResumeVideoPlayback(v, appliedRate, playState);
            }
          }, delay);
        });
      };

      // Upgrade from muted fallback to low-volume keepalive once user interacts with the page
      const onUserGesture = () => {
        if (playState.mutedFallback && !settled) {
          playState.mutedFallback = false;
          try {
            video.muted = false;
            video.volume = 0.0005;
          } catch {
            // ignore
          }
        }
      };

      video.addEventListener('pause', onVideoPause);
      video.addEventListener('ended', onVideoEnded);
      video.addEventListener('stalled', onVideoStalled);
      document.addEventListener('visibilitychange', onVisChange);
      window.addEventListener('pointerdown', onUserGesture, true);
      window.addEventListener('keydown', onUserGesture, true);

      // Web Worker 1s heartbeat (not throttled to 1/min in background tabs)
      stopTicker = createBackgroundTicker(1000, () => {
        if (settled || completing) return;
        const now = Date.now();
        const tickDelta = now - prevTickAt;
        prevTickAt = now;

        if (isCancelled()) {
          try { video.pause(); } catch {}
          finish({ ok: false, stopped: true });
          return;
        }

        const gate = detectBlockingGate();
        if (gate) {
          try { video.pause(); } catch {}
          onBlocked(gate);
          finish({ ok: false, blocked: true });
          return;
        }

        const curVideo = document.querySelector('#videoContStudy video, .video-player-wrapper video, video') || video;
        const dur = Number.isFinite(curVideo.duration) && curVideo.duration > 0 ? curVideo.duration : 0;
        const cur = Number.isFinite(curVideo.currentTime) ? curVideo.currentTime : 0;

        if (dur > 0) {
          const pct = Math.min(100, Math.round((cur / dur) * 100));
          onProgress(pct);
          onStatus(`正在播放「${resource.title}」${formatDuration(cur)} / ${formatDuration(dur)}（${appliedRate}x）`);
        }

        if (curVideo.ended || (dur > 0 && cur >= dur - 0.35)) {
          checkCompleted(curVideo);
          return;
        }

        // If tickDelta > 5s, the OS slept or suspended timers (e.g. lock screen): reset stall counter and resume!
        if (tickDelta > 5000) {
          stalledActiveMs = 0;
          if (!document.hidden) acquireWakeLock();
          if (curVideo.paused && !curVideo.ended) {
            tryResumeVideoPlayback(curVideo, appliedRate, playState);
          }
          tickCount++;
          return;
        }

        if (tickCount % 4 === 0 && Math.abs((curVideo.playbackRate || 1) - appliedRate) > 0.05) {
          applyOfficialVideoSpeed(curVideo, appliedRate, playState.mutedFallback);
        }
        if (curVideo.paused && !curVideo.ended) {
          tryResumeVideoPlayback(curVideo, appliedRate, playState);
        }

        if (Math.abs(cur - lastTime) >= 0.08) {
          lastTime = cur;
          stalledActiveMs = 0;
        } else {
          // Only accumulate active stall time while page is awake (do not falsely skip right after OS lock screen)
          stalledActiveMs += document.hidden ? Math.min(tickDelta, 400) : tickDelta;
          if (stalledActiveMs >= 12000 && stalledActiveMs < 14000) {
            tryResumeVideoPlayback(curVideo, appliedRate, playState);
          } else if (stalledActiveMs >= 60000) {
            onLog(`⚠ 视频「${resource.title}」连续 60 秒无进展，跳过继续`, false);
            finish({ ok: false, skipped: true });
            return;
          }
        }
        tickCount++;
      });
    });
  }

  async function studyCurrentNodeRequiredResources({ speed, isCancelled, onStatus, onProgress, onLog, onBlocked, onItemDone }) {
    // Wait up to 6s for 必学资源 container to render after route load
    let required = [];
    for (let i = 0; i < 20; i++) {
      if (isCancelled()) return { ok: false, stopped: true, count: 0 };
      required = scanRequiredResourcesOnLearnPage();
      if (required.length > 0) break;
      await sleep(300);
    }

    if (required.length === 0) {
      onLog('本节未检测到必学资源卡片，直接继续下一节', true);
      return { ok: true, count: 0 };
    }

    // Track handled keys within this node session + per-video retry count for lock-screen timer recovery
    const handledKeys = new Set();
    const videoRetries = new Map();
    let doneCount = 0;

    for (let guard = 0; guard < required.length + 10; guard++) {
      if (isCancelled()) return { ok: false, stopped: true, count: doneCount };
      const gate = detectBlockingGate();
      if (gate) { onBlocked(gate); return { ok: false, blocked: true, count: doneCount }; }

      const fresh = scanRequiredResourcesOnLearnPage();
      const total = fresh.length;
      const alreadyDone = fresh.filter((r) => r.finished || handledKeys.has(r.key)).length;
      onProgress(total ? Math.round((alreadyDone / total) * 100) : 100);

      const next = fresh.find((r) => !r.finished && !handledKeys.has(r.key));
      if (!next) {
        onProgress(100);
        return { ok: true, count: doneCount, total };
      }

      if (next.isVideo) {
        onStatus(`准备播放必学视频（${alreadyDone + 1}/${total}）：${next.title}`);
        next.card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        await sleep(350);
        if (isCancelled()) return { ok: false, stopped: true, count: doneCount };
        next.card.click();
        await sleep(1600);

        const vidRes = await studyOneVideoResource({
          resource: next,
          speed,
          isCancelled,
          onStatus,
          onProgress,
          onLog,
          onBlocked
        });
        if (vidRes.stopped) return { ok: false, stopped: true, count: doneCount };
        if (vidRes.blocked) return { ok: false, blocked: true, count: doneCount };

        if (vidRes.incompleteAfterEnd) {
          const tries = (videoRetries.get(next.key) || 0) + 1;
          videoRetries.set(next.key, tries);
          if (tries <= 2) {
            onLog(`↻ 「${next.title}」播完但计时未满（锁屏会暂停平台计时），第 ${tries} 次自动补播…`, false);
            const curV = document.querySelector('#videoContStudy video, .video-player-wrapper video, video');
            if (curV) {
              try { curV.currentTime = 0; } catch {}
            }
            await sleep(900);
            continue;
          }
          onLog(`⚠ 「${next.title}」补播后仍未标记完成，先跳过继续下一项`, false);
          handledKeys.add(next.key);
          continue;
        }

        handledKeys.add(next.key);
        if (vidRes.ok) {
          doneCount++;
          onItemDone?.(next);
          onLog(`✓ 必学视频已完成：${next.title}`, true);
        }
      } else {
        onStatus(`正在完成必学资料（${alreadyDone + 1}/${total}）：${next.title}`);
        next.card.scrollIntoView({ behavior: 'smooth', block: 'center' });
        await sleep(300);
        if (isCancelled()) return { ok: false, stopped: true, count: doneCount };

        if (next.isExternal) {
          clickSilentlyWithoutPopup(next.card);
        } else {
          next.card.click();
        }

        // Wait human-like 1.8–3.2s for Ht(T) setCompletedStatus + setupStudy + list refresh
        const waitMs = randomHumanDelay(1800, 3200);
        const start = Date.now();
        while (Date.now() - start < waitMs) {
          if (isCancelled()) return { ok: false, stopped: true, count: doneCount };
          await sleep(250);
        }
        handledKeys.add(next.key);
        doneCount++;
        onItemDone?.(next);
        onLog(`✓ 必学资料已完成：${next.title}`, true);
      }
    }

    return { ok: true, count: doneCount };
  }

  // =========================================================================
  // PART 2: CHAPTER HOMEWORK AUTO-ANSWER & FULL-AUTO BATCH RUNNER
  // =========================================================================

  function isExamloopReviewMode() {
    if (document.querySelector('[mode="REVIEW_MODE"]')) return true;
    const parts = location.pathname.split('/').filter(Boolean);
    if (parts[0] === 'exam' && parts[3] === '2') return true;
    const area = document.querySelector('.question-area-content');
    if (area) {
      const inputs = Array.from(area.querySelectorAll('input'));
      if (inputs.length > 0 && inputs.every((inp) => inp.disabled)) return true;
      const labels = Array.from(area.querySelectorAll('label.user-select.group'));
      if (labels.length > 0 && labels.every((lb) => lb.classList.contains('cursor-default'))) return true;
    }
    return false;
  }

  function detectExamloopQuestionDom() {
    const root = document.querySelector('.question-area-content');
    if (!root) return null;
    const typeEl = root.querySelector('div.flex.items-center.mb-\\[16px\\]');
    const titleEl = root.querySelector('div.flex-1 .mb-\\[32px\\] .text-mainText.font-medium');
    const optionEls = Array.from(root.querySelectorAll('label.user-select.group, div.real-editor'));
    const typeText = (typeEl?.textContent || '').trim();
    const titleText = extractElementText(titleEl);
    let type = null;
    if (typeText.includes('单选')) type = 'single';
    else if (typeText.includes('多选')) type = 'multiple';
    else if (typeText.includes('判断')) type = 'judgement';
    else if (typeText.includes('填空') || typeText.includes('问答')) type = 'completion';
    const sortMatch = typeText.match(/^(\d+)[、.．]/);
    const sortNum = sortMatch ? Number(sortMatch[1]) : null;
    return { root, typeEl, titleEl, optionEls, type, typeText, titleText, sortNum };
  }

  function getExamloopOptionText(optionEl) {
    const span = optionEl.querySelector(':scope > span');
    if (span) return extractElementText(span);
    return removeOptionPrefix(extractElementText(optionEl));
  }

  function isExamloopOptionSelected(optionEl) {
    return optionEl.querySelector('div.bg-mainBg') !== null;
  }

  async function answerExamloopQuestion() {
    const dom = detectExamloopQuestionDom();
    if (!dom || !dom.titleText) return { ok: false, reason: '未检测到当前题目', title: '' };

    const optionTexts = (dom.type === 'single' || dom.type === 'multiple')
      ? dom.optionEls.map(getExamloopOptionText)
      : [];
    const match = findHomeworkAnswer(dom.titleText, {
      type: dom.type,
      optionTexts,
      blankCount: dom.type === 'completion' ? dom.optionEls.length : 0
    });
    if (!match) return { ok: false, reason: '题库未命中', title: dom.titleText, sortNum: dom.sortNum };

    const { item } = match;
    const answers = item.answers || [];
    const qType = dom.type || item.type;

    if (qType === 'judgement') {
      const targetPol = judgePolarity(answers[0] || '');
      const targetEl = dom.optionEls.find((opt) => judgePolarity(getExamloopOptionText(opt)) === targetPol);
      if (!targetEl) return { ok: false, reason: '未匹配到判断选项', title: dom.titleText, sortNum: dom.sortNum };
      if (!isExamloopOptionSelected(targetEl)) {
        targetEl.click();
        await sleep(180);
      }
      return { ok: true, answerText: answers.join(' / '), title: dom.titleText, sortNum: dom.sortNum, module: item.module, blanks: 1 };
    }

    if (qType === 'single') {
      const indices = matchChoiceOptionIndices(answers, dom.optionEls.map(getExamloopOptionText));
      if (!indices.length) return { ok: false, reason: '未匹配到单选选项', title: dom.titleText, sortNum: dom.sortNum };
      const targetEl = dom.optionEls[indices[0]];
      if (!isExamloopOptionSelected(targetEl)) {
        targetEl.click();
        await sleep(180);
      }
      return { ok: true, answerText: answers[0], title: dom.titleText, sortNum: dom.sortNum, module: item.module, blanks: 1 };
    }

    if (qType === 'multiple') {
      const indices = matchChoiceOptionIndices(answers, dom.optionEls.map(getExamloopOptionText));
      if (!indices.length) return { ok: false, reason: '未匹配到多选选项', title: dom.titleText, sortNum: dom.sortNum };
      const targetSet = new Set(indices);
      for (let i = 0; i < dom.optionEls.length; i++) {
        const opt = dom.optionEls[i];
        const selected = isExamloopOptionSelected(opt);
        if ((targetSet.has(i) && !selected) || (!targetSet.has(i) && selected)) {
          opt.click();
          await sleep(190 + Math.round(Math.random() * 140));
        }
      }
      return { ok: true, answerText: answers.join('；'), title: dom.titleText, sortNum: dom.sortNum, module: item.module, blanks: indices.length };
    }

    if (qType === 'completion') {
      const blankEls = dom.optionEls;
      if (!blankEls.length) return { ok: false, reason: '未找到填空输入框', title: dom.titleText, sortNum: dom.sortNum };
      const fillList = blankEls.length === 1 && answers.length > 1 ? [answers.join(' ')] : answers;
      if (fillList.length !== blankEls.length) {
        return { ok: false, reason: `填空数量不匹配（页面 ${blankEls.length} 空，题库 ${fillList.length} 空）`, title: dom.titleText, sortNum: dom.sortNum };
      }
      for (let i = 0; i < blankEls.length; i++) {
        const el = blankEls[i];
        const val = String(fillList[i] ?? '');
        if (el.classList.contains('real-editor') && el.ckeditorInstance) {
          el.ckeditorInstance.data.set(val);
        } else {
          const input = el.querySelector('input, textarea');
          if (input) {
            if (input.disabled) return { ok: false, reason: '输入框为只读状态', title: dom.titleText, sortNum: dom.sortNum };
            setInputValue(input, val);
          }
        }
        await sleep(150 + Math.round(Math.random() * 160));
      }
      return { ok: true, answerText: fillList.join(' | '), title: dom.titleText, sortNum: dom.sortNum, module: item.module, blanks: blankEls.length };
    }

    return { ok: false, reason: `暂不支持的题型：${dom.typeText}`, title: dom.titleText, sortNum: dom.sortNum };
  }

  function getExamloopSheetButtons() {
    return Array.from(document.querySelectorAll('div.grid button')).filter((b) =>
      /^\d+$/.test((b.innerText || '').trim())
    );
  }

  function getExamloopNextButton() {
    return Array.from(document.querySelectorAll('button')).find((b) =>
      (b.textContent || '').trim().includes('下一题')
    );
  }

  function getExamloopSubmitButton() {
    return Array.from(document.querySelectorAll('button')).find((b) => {
      const t = (b.innerText || b.textContent || '').trim();
      return t === '提交作业' || t === '提交试卷';
    });
  }

  function getExamloopProgressPercent() {
    const m = (document.body.innerText || '').match(/答题进度[：:]\s*(\d+(?:\.\d+)?)%/);
    return m ? parseFloat(m[1]) : null;
  }

  async function waitForExamloopQuestionChange(prevSignature, timeoutMs = 4500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const dom = detectExamloopQuestionDom();
      const sig = dom ? `${dom.sortNum}|${dom.titleText}` : '';
      if (dom && dom.titleText && sig !== prevSignature) {
        await sleep(180);
        return true;
      }
      await sleep(120);
    }
    return false;
  }

  function isElementVisiblyRendered(el) {
    if (!el || !el.isConnected) return false;
    try {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch {
      return false;
    }
  }

  function findExamloopConfirmButton() {
    // ConfirmDialog (qo) renders "确定" as a <div class="... bg-[#0D0D0D] text-white user-select">确定</div> (NOT a <button>!)
    const candidates = Array.from(document.querySelectorAll('button, div, span')).filter((el) => {
      if (el.closest('#engforge-hud')) return false;
      if (el.children.length > 0) return false;
      if (!isElementVisiblyRendered(el)) return false;
      const t = (el.innerText || el.textContent || '').trim();
      return t === '确定' || t === '确认提交' || t === '立即交卷';
    });
    if (!candidates.length) return null;
    const styledPrimary = candidates.find((el) => {
      const cls = String(el.className || '');
      return cls.includes('bg-[#0D0D0D]') || cls.includes('bg-black') || cls.includes('text-white');
    });
    return styledPrimary || candidates[candidates.length - 1];
  }

  async function dismissExamloopLocalRestoreIfPresent() {
    // Handle optional "本地答案恢复" prompt so ExamPage zt() never throws "请先完成本地答案恢复选择"
    const bodyTxt = document.body.innerText || '';
    if (!/本地答案|恢复上次作答|发现本地缓存/.test(bodyTxt)) return false;
    const btn = Array.from(document.querySelectorAll('button, div, span')).find((el) => {
      if (el.closest('#engforge-hud') || el.children.length > 0 || !isElementVisiblyRendered(el)) return false;
      const t = (el.innerText || el.textContent || '').trim();
      return /使用服务器|放弃本地|不恢复|恢复本地/.test(t);
    });
    if (btn) {
      btn.click();
      await sleep(500);
      return true;
    }
    return false;
  }

  async function submitExamloopPaper(logFn) {
    await dismissExamloopLocalRestoreIfPresent();

    const syncStart = Date.now();
    while (Date.now() - syncStart < 12000) {
      const txt = document.body.innerText || '';
      const saving = txt.includes('正在保存答案') || txt.includes('正在上传');
      const submitBtn = getExamloopSubmitButton();
      if (!saving && submitBtn && !submitBtn.disabled) break;
      await sleep(300);
    }

    const submitBtn = getExamloopSubmitButton();
    if (!submitBtn || submitBtn.disabled) return { ok: false, reason: '未找到可用的「提交作业」按钮' };

    logFn('正在点击「提交作业」…', true);
    submitBtn.click();

    const dlgStart = Date.now();
    let confirmBtn = null;
    while (Date.now() - dlgStart < 7000) {
      confirmBtn = findExamloopConfirmButton();
      if (confirmBtn) break;
      await sleep(200);
    }

    if (!confirmBtn) return { ok: false, reason: '未检测到交卷确认弹窗' };

    const p = getRunningPipeline('homework');
    if (p) savePipeline({ ...p, homework: { ...p.homework, phase: 'submitting', submittedAt: Date.now() } });

    await sleep(450);
    logFn('已点击弹窗「确定」，等待服务端确认交卷…', true);
    confirmBtn.click();

    const subStart = Date.now();
    while (Date.now() - subStart < 20000) {
      if (isExamloopReviewMode()) return { ok: true };
      const bodyTxt = document.body.innerText || '';
      if (bodyTxt.includes('试卷已提交') || bodyTxt.includes('提交成功') || bodyTxt.includes('交卷成功')) return { ok: true };
      await sleep(350);
    }
    return { ok: false, reason: '交卷响应超时，请核对页面状态' };
  }

  async function initExamloopPage() {
    const ready = await waitForSelector('.question-area-content', 15000);
    if (!ready) return;

    const pipe = getRunningPipeline('homework');
    const prefs = getPrefs();

    const ui = mountHud(
      pipe ? getStageBadgeText(pipe) : '同步中…',
      `
        <div class="ef-status" id="ef-status">正在加载静态题库…</div>
        <div class="ef-meta">
          <span id="ef-progress-text">进度 0 / 0</span>
          <span id="ef-hit-text">命中 0</span>
        </div>
        <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-progress-bar"></div></div>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-start-btn" type="button" disabled>${pipe ? '暂停托管' : '开始自动答题'}</button>
          <button class="ef-btn-secondary" id="ef-one-btn" type="button" disabled>答当前题</button>
        </div>
        <div class="ef-panel" id="ef-delay-panel" style="${pipe ? 'display:none' : ''}">
          <div class="ef-row">
            <span>作答间隔</span>
            <select id="ef-delay-select">
              <option value="fast" ${prefs.hwPreset === 'fast' ? 'selected' : ''}>快速（0.6–1.2s）</option>
              <option value="human" ${prefs.hwPreset === 'human' ? 'selected' : ''}>拟真（1.5–3.5s · 推荐）</option>
              <option value="safe" ${prefs.hwPreset === 'safe' ? 'selected' : ''}>稳妥（3.0–6.0s）</option>
            </select>
          </div>
        </div>
        <div class="ef-log" id="ef-log"></div>
        <div class="ef-foot">
          <a class="ef-link" id="ef-refresh-btn">刷新题库</a>
          <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">EngForge v${VERSION} ↗</a>
        </div>
      `
    );

    const statusEl = ui.q('#ef-status');
    const progressText = ui.q('#ef-progress-text');
    const hitText = ui.q('#ef-hit-text');
    const progressBar = ui.q('#ef-progress-bar');
    const startBtn = ui.q('#ef-start-btn');
    const oneBtn = ui.q('#ef-one-btn');
    const delaySelect = ui.q('#ef-delay-select');
    const logBox = ui.q('#ef-log');
    const refreshBtn = ui.q('#ef-refresh-btn');

    let running = false;
    let stopRequested = false;

    const getDelayBounds = () => {
      const p = getRunningPipeline('homework');
      if (p?.config) return [(p.config.hwMinSec || 1.5) * 1000, (p.config.hwMaxSec || 3.5) * 1000];
      const v = delaySelect.value;
      if (v === 'fast') return [600, 1200];
      if (v === 'safe') return [3000, 6000];
      return [1500, 3500];
    };

    const runWholePaper = async (isBatchMode) => {
      if (isExamloopReviewMode()) {
        statusEl.textContent = '当前为解析预览模式（只读），无需作答。';
        return { ok: false, review: true };
      }

      running = true;
      stopRequested = false;
      startBtn.textContent = isBatchMode ? '暂停托管' : '暂停';
      startBtn.classList.add('ef-danger');
      startBtn.disabled = false;
      oneBtn.disabled = true;
      logBox.innerHTML = '';

      const [minMs, maxMs] = getDelayBounds();
      await dismissExamloopLocalRestoreIfPresent();
      const sheetBtns = getExamloopSheetButtons();
      const total = sheetBtns.length;
      let done = 0;
      let hits = 0;
      const missedNums = [];

      const updateProgress = () => {
        const denom = total || done || 1;
        progressText.textContent = `进度 ${done} / ${total || '?'}`;
        hitText.textContent = `命中 ${hits}`;
        progressBar.style.width = `${Math.min(100, Math.round((done / denom) * 100))}%`;
      };

      try {
        if (sheetBtns.length > 0) {
          for (let i = 0; i < sheetBtns.length; i++) {
            if (stopRequested) break;
            const currentButtons = getExamloopSheetButtons();
            const btn = currentButtons[i];
            if (btn) {
              const curDom = detectExamloopQuestionDom();
              const targetSort = Number((btn.innerText || '').trim());
              if (!curDom || curDom.sortNum !== targetSort) {
                const prevSig = curDom ? `${curDom.sortNum}|${curDom.titleText}` : '';
                btn.click();
                await waitForExamloopQuestionChange(prevSig);
              }
            }
            if (stopRequested) break;

            const curDom = detectExamloopQuestionDom();
            const res = await answerExamloopQuestion();
            done++;
            if (res.ok) {
              hits++;
              appendHudLog(logBox, `✓ 第 ${i + 1} 题：${String(res.answerText || '').slice(0, 40)}`, true);
            } else {
              missedNums.push(i + 1);
              appendHudLog(logBox, `✕ 第 ${i + 1} 题：${res.reason}`, false);
            }
            updateProgress();
            statusEl.textContent = `正在作答 · 第 ${done} / ${total} 题`;

            if (i < sheetBtns.length - 1 && !stopRequested) {
              await sleep(randomHumanDelay(minMs, maxMs, (curDom?.titleText || '').length, res.blanks || 1));
            }
          }
        } else {
          let step = 0;
          while (!stopRequested && step < 200) {
            step++;
            const curDom = detectExamloopQuestionDom();
            const prevSig = curDom ? `${curDom.sortNum}|${curDom.titleText}` : '';
            const res = await answerExamloopQuestion();
            done++;
            if (res.ok) {
              hits++;
              appendHudLog(logBox, `✓ 第 ${done} 题：${String(res.answerText || '').slice(0, 40)}`, true);
            } else {
              missedNums.push(done);
              appendHudLog(logBox, `✕ 第 ${done} 题：${res.reason}`, false);
            }
            updateProgress();
            const nextBtn = getExamloopNextButton();
            if (!nextBtn || nextBtn.disabled) break;
            await sleep(randomHumanDelay(minMs, maxMs, (curDom?.titleText || '').length, res.blanks || 1));
            if (stopRequested) break;
            nextBtn.click();
            if (!(await waitForExamloopQuestionChange(prevSig))) break;
          }
        }

        if (stopRequested) {
          statusEl.textContent = `已暂停并保存断点（本卷已答 ${done} 题，命中 ${hits} 题）。`;
          return { ok: false, stopped: true };
        }

        await sleep(900);

        if (!isBatchMode) {
          statusEl.textContent = `全部完成：共处理 ${done} 题，命中 ${hits} 题。请核对后手动提交。`;
          return { ok: true, done, hits };
        }

        const activePipe = getRunningPipeline('homework');
        if (!activePipe) return { ok: false, stopped: true };

        const progressPct = getExamloopProgressPercent();
        const allMatched = done > 0 && hits === done && (total === 0 || done === total);
        const allSaved = progressPct === null || progressPct >= 99.9;

        if (!allMatched || !allSaved) {
          const failMsg = !allMatched
            ? `保满分安全阀触发：第 ${missedNums.join('、')} 题未命中，已暂停并保存断点，请手动检查后再提交。`
            : `保满分安全阀触发：页面答题进度为 ${progressPct}%（非 100%），已暂停并保存断点，请手动核对。`;
          statusEl.textContent = failMsg;
          appendHudLog(logBox, `⚠ ${failMsg}`, false);
          savePipeline({
            ...activePipe,
            status: 'paused',
            pauseReason: 'guard',
            pauseMessage: failMsg,
            homework: {
              ...activePipe.homework,
              phase: 'paused_guard',
              failedTasks: Array.from(new Set([...(activePipe.homework.failedTasks || []), activePipe.homework.currentTask || document.title]))
            }
          });
          return { ok: false, guarded: true };
        }

        if (!activePipe.config.hwAutoSubmit) {
          statusEl.textContent = `已全部命中（${hits}/${done}），请核对后手动交卷；返回任务页后可继续。`;
          appendHudLog(logBox, `✓ 本卷 ${hits}/${done} 题全部命中（待人工核对）`, true);
          return { ok: true, manualSubmit: true };
        }

        statusEl.textContent = `${hits}/${done} 题全部命中，正在自动交卷…`;
        const sub = await submitExamloopPaper((msg, ok) => appendHudLog(logBox, msg, ok));
        if (!sub.ok) {
          statusEl.textContent = `自动交卷未确认：${sub.reason}，已暂停并保存断点请手动核对。`;
          appendHudLog(logBox, `✕ ${sub.reason}`, false);
          pausePipeline('error', sub.reason);
          return { ok: false };
        }

        const latest = getRunningPipeline('homework');
        if (latest) {
          const completedTasks = Array.from(new Set([...(latest.homework.completedTasks || []), latest.homework.currentTask || '当前测验']));
          savePipeline({
            ...latest,
            homework: {
              ...latest.homework,
              phase: 'returning',
              completedTasks,
              totalHits: (latest.homework.totalHits || 0) + hits,
              totalQuestions: (latest.homework.totalQuestions || 0) + done
            }
          });
          const restSec = Math.round(randomHumanDelay((latest.config.hwRestMinSec || 5) * 1000, (latest.config.hwRestMaxSec || 10) * 1000) / 1000);
          const okWait = await countdownWithCancel(
            restSec,
            () => stopRequested || !getRunningPipeline('homework'),
            (left) => { statusEl.textContent = `✓ 本卷已满分提交！${left} 秒后返回列表继续下一项…`; }
          );
          if (okWait && latest.homework.returnUrl) location.href = latest.homework.returnUrl;
        }
        return { ok: true, submitted: true };
      } catch (err) {
        statusEl.textContent = `运行出错：${err.message || err}`;
        appendHudLog(logBox, `✕ 异常：${err.message || err}`, false);
        if (isBatchMode) pausePipeline('error', String(err.message || err));
        return { ok: false };
      } finally {
        running = false;
        stopRequested = false;
        startBtn.classList.remove('ef-danger');
        startBtn.textContent = '重新自动答题';
        startBtn.disabled = false;
        oneBtn.disabled = false;
      }
    };

    const setBankReady = async (force = false) => {
      ui.badge.textContent = '同步中…';
      startBtn.disabled = true;
      oneBtn.disabled = true;
      try {
        const res = await loadHwBank(force);
        const curPipe = getRunningPipeline('homework');
        ui.badge.textContent = curPipe ? getStageBadgeText(curPipe) : `${res.count} 题就绪`;

        if (isExamloopReviewMode()) {
          if (curPipe && (curPipe.homework.phase === 'submitting' || curPipe.homework.phase === 'returning')) {
            const completedTasks = Array.from(new Set([...(curPipe.homework.completedTasks || []), curPipe.homework.currentTask || '当前测验']));
            savePipeline({ ...curPipe, homework: { ...curPipe.homework, phase: 'returning', completedTasks } });
            startBtn.textContent = '暂停托管';
            startBtn.classList.add('ef-danger');
            startBtn.disabled = false;
            const restSec = Math.round(randomHumanDelay((curPipe.config.hwRestMinSec || 5) * 1000, (curPipe.config.hwRestMaxSec || 10) * 1000) / 1000);
            const okWait = await countdownWithCancel(
              restSec,
              () => stopRequested || !getRunningPipeline('homework'),
              (left) => { statusEl.textContent = `✓ 检测到试卷已提交，${left} 秒后返回作业列表…`; }
            );
            if (okWait && curPipe.homework.returnUrl) location.href = curPipe.homework.returnUrl;
            return;
          }
          statusEl.textContent = '当前为解析预览模式（只读），无需作答。';
          return;
        }

        if (curPipe) {
          const taskName = (curPipe.homework.currentTask || '当前测验').replace(/^作业任务/, '');
          statusEl.textContent = `已进入「${taskName}」，即将自动作答…`;
          appendHudLog(logBox, `静态题库就绪（${res.count} 题）· 开始作答「${taskName}」`, true);
          await sleep(900);
          if (getRunningPipeline('homework')) await runWholePaper(true);
        } else {
          statusEl.textContent = `题库已就绪（共 ${res.count} 题），点击下方开始作答。`;
          startBtn.disabled = false;
          oneBtn.disabled = false;
        }
      } catch (err) {
        ui.badge.textContent = '加载失败';
        statusEl.textContent = `题库加载失败：${err.message || err}，请点击「刷新题库」重试。`;
      }
    };

    refreshBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (!running) setBankReady(true);
    });

    oneBtn.addEventListener('click', async () => {
      if (running || isExamloopReviewMode()) return;
      oneBtn.disabled = true;
      const res = await answerExamloopQuestion();
      const idxLabel = res.sortNum ? `第 ${res.sortNum} 题` : '当前题';
      if (res.ok) {
        statusEl.textContent = `${idxLabel}已作答（${res.module || '题库命中'}）`;
        appendHudLog(logBox, `✓ ${idxLabel}：${String(res.answerText || '').slice(0, 42)}`, true);
      } else {
        statusEl.textContent = `${idxLabel}未完成：${res.reason}`;
        appendHudLog(logBox, `✕ ${idxLabel}：${res.reason}`, false);
      }
      oneBtn.disabled = false;
    });

    startBtn.addEventListener('click', async () => {
      if (running || getRunningPipeline('homework')) {
        stopRequested = true;
        pausePipeline('user', '已在章节测验作答页暂停，进度已保存。');
        startBtn.disabled = true;
        statusEl.textContent = '已暂停并保存断点…';
        return;
      }
      await runWholePaper(false);
    });

    await setBankReady(false);
  }

  // ---------- 2B. taskAndExam Page (Homework Selection + Batch & Pipeline Stage 3) ----------

  function scanUnfinishedHomeworks() {
    const cards = Array.from(document.querySelectorAll('.homework-test-content-item'));
    const list = [];
    for (const card of cards) {
      const title = (card.querySelector('.title-text')?.innerText || '').trim();
      const btn = card.querySelector('.status-btn');
      const btnText = (btn?.innerText || '').trim();
      const btnCls = String(btn?.className || '');
      const clickable =
        Boolean(btn) &&
        !btnCls.includes('disabled') &&
        !btnCls.includes('unstarted') &&
        !btnCls.includes('success') &&
        /去完成|继续|去补交|重做/.test(btnText);
      if (title && clickable) list.push({ title, btnText, card, btn });
    }
    return list;
  }

  async function waitForHomeworkCardsLoaded(timeoutMs = 8000) {
    const start = Date.now();
    let emptyTicks = 0;
    while (Date.now() - start < timeoutMs) {
      const cards = document.querySelectorAll('.homework-test-content-item');
      if (cards.length > 0) {
        await sleep(300);
        return true;
      }
      const container = document.querySelector('.homework-test-content, .homework-test');
      const txt = (container?.innerText || '').trim();
      const hasEmptyState = Boolean(
        document.querySelector('.homework-test-content .el-empty, .homework-test .empty-box, .homework-test .no-data') ||
        /暂无(?:作业|任务|数据|内容)/.test(txt)
      );
      if (hasEmptyState) {
        emptyTicks++;
        if (emptyTicks >= 3) return false;
      } else {
        emptyTicks = 0;
      }
      await sleep(300);
    }
    return document.querySelectorAll('.homework-test-content-item').length > 0;
  }

  async function ensureUnfinishedHomeworkTab() {
    const hwCat = Array.from(document.querySelectorAll('.task-name')).find((el) => el.innerText.trim() === '作业');
    if (hwCat) {
      const box = hwCat.closest('[class*=task-type], [class*=item], [class*=card]');
      if (box && !String(box.className).includes('active')) {
        box.click();
        await sleep(800);
      }
    }
    const unfinTab = Array.from(document.querySelectorAll('.status .name')).find((el) => el.innerText.trim() === '未完成');
    if (unfinTab && !unfinTab.classList.contains('active')) {
      unfinTab.click();
      await sleep(700);
    }
    await waitForHomeworkCardsLoaded(8000);
  }

  async function initTaskAndExamPage(token) {
    await waitForSelector('.homework-test, .homework-test-content, .status', 12000);
    if (token !== currentRouteToken) return;
    await sleep(600);
    if (token !== currentRouteToken) return;

    await ensureUnfinishedHomeworkTab();
    if (token !== currentRouteToken) return;

    const ctx = extractCourseContext();
    const prefs = getPrefs();
    let pipe = getPipeline();
    let unfinished = scanUnfinishedHomeworks();

    if (pipe && pipe.status === 'running' && getCurrentStage(pipe) === 'homework') {
      const hw = pipe.homework || {};
      if (hw.phase === 'submitting' || hw.phase === 'returning') {
        const stillPending = unfinished.some((u) => u.title === hw.currentTask);
        const completedTasks = !stillPending && hw.currentTask
          ? Array.from(new Set([...(hw.completedTasks || []), hw.currentTask]))
          : (hw.completedTasks || []);
        pipe = savePipeline({
          ...pipe,
          courseId: ctx.courseId || pipe.courseId,
          classId: ctx.classId || pipe.classId,
          mapUid: ctx.mapUid || pipe.mapUid,
          homework: { ...hw, completedTasks, phase: 'picking', currentTask: '', returnUrl: location.href }
        });
      }
    }

    const ksUrl = buildKnowledgeStudyUrl(ctx);
    const hasPausedCheckpoint = pipe && pipe.status === 'paused' && (!pipe.courseId || pipe.courseId === ctx.courseId);

    const ui = mountHud(
      unfinished.length > 0 ? `待完成 ${unfinished.length} 项` : '已全完成',
      `
        <div id="ef-hw-resume-slot"></div>
        <div class="ef-status" id="ef-hw-status"></div>
        <div class="ef-pill-list" id="ef-hw-pills"></div>
        <div class="ef-panel" id="ef-hw-cfg-panel">
          <div class="ef-row">
            <span>单题间隔</span>
            <select id="ef-hw-preset">
              <option value="fast" ${prefs.hwPreset === 'fast' ? 'selected' : ''}>快速（0.6–1.2s）</option>
              <option value="human" ${prefs.hwPreset === 'human' ? 'selected' : ''}>拟真（1.5–3.5s · 推荐）</option>
              <option value="safe" ${prefs.hwPreset === 'safe' ? 'selected' : ''}>稳妥（3.0–6.0s）</option>
              <option value="custom" ${prefs.hwPreset === 'custom' ? 'selected' : ''}>自定义</option>
            </select>
          </div>
          <div class="ef-row" id="ef-hw-custom-row" style="${prefs.hwPreset === 'custom' ? '' : 'display:none'}">
            <span>间隔区间（秒）</span>
            <div class="ef-custom-range">
              <input type="number" id="ef-hw-min" min="0.4" max="30" step="0.2" value="${prefs.hwMinSec}" />
              <span>~</span>
              <input type="number" id="ef-hw-max" min="0.6" max="60" step="0.2" value="${prefs.hwMaxSec}" />
            </div>
          </div>
          <div class="ef-row">
            <span>卷间间隔</span>
            <select id="ef-hw-rest">
              <option value="3-6" ${prefs.hwRestMinSec === 3 ? 'selected' : ''}>3–6 秒</option>
              <option value="5-10" ${prefs.hwRestMinSec === 5 ? 'selected' : ''}>5–10 秒 · 推荐</option>
              <option value="10-18" ${prefs.hwRestMinSec === 10 ? 'selected' : ''}>10–18 秒</option>
            </select>
          </div>
          <div class="ef-row">
            <span>交卷方式</span>
            <select id="ef-hw-submit-mode">
              <option value="auto" ${prefs.hwAutoSubmit ? 'selected' : ''}>满分自动交卷</option>
              <option value="manual" ${!prefs.hwAutoSubmit ? 'selected' : ''}>答完暂停核对</option>
            </select>
          </div>
        </div>
        <label class="ef-consent" id="ef-hw-consent-wrap">
          <input type="checkbox" id="ef-hw-consent" />
          <span>确认在 100% 命中且进度 100% 时自动交卷，并连续完成剩余作业。</span>
        </label>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-hw-start" type="button"></button>
          <button class="ef-btn-secondary" id="ef-hw-rescan" type="button">刷新</button>
        </div>
        <div class="ef-log" id="ef-hw-log"></div>
        <div class="ef-foot">
          ${ksUrl ? `<a class="ef-link" href="${ksUrl}">← 返回一键托管</a>` : '<span>动态识别剩余作业</span>'}
          <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">EngForge v${VERSION} ↗</a>
        </div>
      `
    );

    const resumeSlot = ui.q('#ef-hw-resume-slot');
    const statusEl = ui.q('#ef-hw-status');
    const pillsEl = ui.q('#ef-hw-pills');
    const presetSel = ui.q('#ef-hw-preset');
    const customRow = ui.q('#ef-hw-custom-row');
    const minInp = ui.q('#ef-hw-min');
    const maxInp = ui.q('#ef-hw-max');
    const restSel = ui.q('#ef-hw-rest');
    const submitModeSel = ui.q('#ef-hw-submit-mode');
    const consentWrap = ui.q('#ef-hw-consent-wrap');
    const consentBox = ui.q('#ef-hw-consent');
    const startBtn = ui.q('#ef-hw-start');
    const rescanBtn = ui.q('#ef-hw-rescan');
    const logBox = ui.q('#ef-hw-log');

    let cancelled = false;

    const readConfig = () => {
      const preset = presetSel.value;
      let minSec = 1.5;
      let maxSec = 3.5;
      if (preset === 'fast') { minSec = 0.6; maxSec = 1.2; }
      else if (preset === 'safe') { minSec = 3.0; maxSec = 6.0; }
      else if (preset === 'custom') {
        minSec = Math.max(0.4, parseFloat(minInp.value) || 1.5);
        maxSec = Math.max(minSec, parseFloat(maxInp.value) || minSec + 1);
      }
      const [rMin, rMax] = restSel.value.split('-').map(Number);
      const autoSubmit = submitModeSel.value === 'auto';
      updatePrefs({ hwPreset: preset, hwMinSec: minSec, hwMaxSec: maxSec, hwRestMinSec: rMin || 5, hwRestMaxSec: rMax || 10, hwAutoSubmit: autoSubmit });
      return { hwMinSec: minSec, hwMaxSec: maxSec, hwRestMinSec: rMin || 5, hwRestMaxSec: rMax || 10, hwAutoSubmit: autoSubmit };
    };

    const renderResumeCard = () => {
      const p = getPipeline();
      if (!p || p.status !== 'paused' || (p.courseId && ctx.courseId && p.courseId !== ctx.courseId)) {
        resumeSlot.innerHTML = '';
        return;
      }
      resumeSlot.innerHTML = buildResumeCardHtml(p, 'ef-hw-resume-btn', 'ef-hw-discard-btn');
      ui.q('#ef-hw-resume-btn')?.addEventListener('click', async () => {
        const latest = getPipeline();
        if (!latest) return;
        const resumed = savePipeline({ ...latest, status: 'running', pauseReason: '', pauseMessage: '' });
        if (getCurrentStage(resumed) === 'homework') {
          cancelled = false;
          refreshUi();
          await openNextHomework();
        } else {
          navigateToPipelineStage(resumed);
        }
      });
      ui.q('#ef-hw-discard-btn')?.addEventListener('click', () => {
        clearPipeline();
        renderResumeCard();
        refreshUi();
        statusEl.textContent = '已清除上次断点，可重新开始。';
      });
    };

    const refreshUi = () => {
      unfinished = scanUnfinishedHomeworks();
      const active = getRunningPipeline('homework');
      ui.badge.textContent = active ? getStageBadgeText(active) : (unfinished.length > 0 ? `待完成 ${unfinished.length} 项` : '全部已完成');
      pillsEl.innerHTML = unfinished.length
        ? unfinished.map((u) => `<span class="ef-pill">${escapeHtml(u.title.replace(/^作业任务/, ''))}</span>`).join('')
        : '<span class="ef-pill">当前列表无待完成测验</span>';

      const needConsent = submitModeSel.value === 'auto';
      consentWrap.style.display = needConsent && !active ? 'flex' : 'none';
      const hwCfgPanel = ui.q('#ef-hw-cfg-panel');
      if (hwCfgPanel) hwCfgPanel.style.display = active ? 'none' : 'block';

      if (active) {
        startBtn.textContent = '暂停托管';
        startBtn.classList.add('ef-danger');
        startBtn.disabled = false;
      } else {
        startBtn.classList.remove('ef-danger');
        startBtn.textContent = unfinished.length ? `自动连刷剩余 ${unfinished.length} 项` : '暂无剩余作业';
        startBtn.disabled = unfinished.length === 0 || (needConsent && !consentBox.checked);
      }
      renderResumeCard();
    };

    presetSel.addEventListener('change', () => { customRow.style.display = presetSel.value === 'custom' ? 'flex' : 'none'; readConfig(); });
    submitModeSel.addEventListener('change', () => { readConfig(); refreshUi(); });
    consentBox.addEventListener('change', refreshUi);

    const openNextHomework = async () => {
      const curPipe = getRunningPipeline('homework');
      if (!curPipe || cancelled || token !== currentRouteToken) return;

      await ensureUnfinishedHomeworkTab();
      unfinished = scanUnfinishedHomeworks();
      const hw = curPipe.homework || {};
      const skipSet = new Set([...(hw.failedTasks || []), ...(hw.skippedTasks || [])]);
      const next = unfinished.find((u) => !skipSet.has(u.title));

      if (!next) {
        const doneCount = (hw.completedTasks || []).length;
        const adv = completeCurrentStageOrFinish(curPipe);
        if (adv.done) {
          const stDone = adv.pipeline.study?.completedNodes?.length || 0;
          const msDone = adv.pipeline.mastery?.completedNodes?.length || 0;
          const summaryParts = [];
          if (stDone) summaryParts.push(`刷课 ${stDone} 节`);
          if (msDone) summaryParts.push(`掌握度 ${msDone} 节`);
          if (doneCount) summaryParts.push(`章节测验 ${doneCount} 项`);
          statusEl.textContent = summaryParts.length
            ? `✓ 全自动托管全部完成！累计完成：${summaryParts.join(' · ')}。`
            : '✓ 当前已无待完成章节测验！';
          appendHudLog(logBox, statusEl.textContent, true);
          refreshUi();
        } else {
          statusEl.textContent = `✓ 章节测验阶段已完成，正在切换至下一阶段（${STAGE_LABELS[adv.nextStage]}）…`;
          await sleep(1000);
          navigateToPipelineStage(adv.pipeline);
        }
        return;
      }

      savePipeline({
        ...curPipe,
        homework: { ...hw, returnUrl: location.href, currentTask: next.title, phase: 'opening_detail' }
      });
      statusEl.textContent = `已完成 ${(hw.completedTasks || []).length} 项，正在进入「${next.title.replace(/^作业任务/, '')}」…`;
      appendHudLog(logBox, `→ 进入测验：${next.title}`, true);
      refreshUi();

      const clickEl = next.btn || next.card;
      const opened = await clickAndFollowInSameTab(clickEl, 12000);
      if (!opened && token === currentRouteToken && !location.pathname.includes('/testDetail/')) {
        // If another tab already took over (phase moved past opening_detail), yield cleanly instead of colliding
        const latestAfter = getPipeline();
        const phaseNow = latestAfter?.homework?.phase;
        if (latestAfter?.status === 'running' && (phaseNow === 'answering' || phaseNow === 'submitting')) {
          statusEl.textContent = `已在新标签页继续作答「${next.title}」，本页保持待命。`;
          appendHudLog(logBox, `→ 已在新标签页接管「${next.title}」`, true);
          return;
        }
        appendHudLog(logBox, `✕ 未能自动打开「${next.title}」，已暂停并保存断点`, false);
        pausePipeline('error', `未能自动打开测验「${next.title}」`);
        refreshUi();
      }
    };

    rescanBtn.addEventListener('click', async () => {
      await ensureUnfinishedHomeworkTab();
      refreshUi();
      statusEl.textContent = `已重新扫描：发现 ${unfinished.length} 项未完成章节测验。`;
    });

    startBtn.addEventListener('click', async () => {
      if (getRunningPipeline('homework')) {
        cancelled = true;
        pausePipeline('user', '已在任务列表页暂停，进度已保存。');
        statusEl.textContent = '已暂停章节测验连刷并保存断点。';
        appendHudLog(logBox, '用户手动暂停（断点已保存）', false);
        refreshUi();
        return;
      }

      const hwCfg = readConfig();
      if (hwCfg.hwAutoSubmit && !consentBox.checked) {
        statusEl.textContent = '请先勾选上方知情同意确认框。';
        return;
      }

      startBtn.disabled = true;
      statusEl.textContent = '正在预加载静态题库…';
      try {
        const res = await loadHwBank(false);
        appendHudLog(logBox, `✓ 题库就绪（${res.count} 题），开始连刷剩余 ${unfinished.length} 项`, true);
      } catch (err) {
        statusEl.textContent = `题库加载失败：${err.message || err}`;
        refreshUi();
        return;
      }

      cancelled = false;
      createPipeline({
        stages: ['homework'],
        scope: 'homework',
        ctx,
        config: {
          ...hwCfg,
          videoSpeed: prefs.videoSpeed,
          masteryMinSec: prefs.masteryMinSec,
          masteryMaxSec: prefs.masteryMaxSec,
          masteryRestMinSec: prefs.masteryRestMinSec,
          masteryRestMaxSec: prefs.masteryRestMaxSec,
          maxAttempts: 2
        }
      });
      await openNextHomework();
    });

    refreshUi();

    const activePipe = getRunningPipeline('homework');
    if (activePipe) {
      const doneList = activePipe.homework?.completedTasks || [];
      if (doneList.length > 0) appendHudLog(logBox, `已完成：${doneList.map((t) => t.replace(/^作业任务/, '')).join('、')}`, true);
      if (unfinished.length === 0) {
        await openNextHomework();
      } else {
        const restSec = doneList.length > 0
          ? Math.round(randomHumanDelay((activePipe.config.hwRestMinSec || 5) * 1000, (activePipe.config.hwRestMaxSec || 10) * 1000) / 1000)
          : 2;
        const okWait = await countdownWithCancel(
          restSec,
          () => cancelled || token !== currentRouteToken || !getRunningPipeline('homework'),
          (left) => { statusEl.textContent = `剩余 ${unfinished.length} 项作业，${left} 秒后进入下一项…`; }
        );
        if (okWait) await openNextHomework();
      }
    } else if (!hasPausedCheckpoint) {
      statusEl.textContent = unfinished.length
        ? `已识别剩余 ${unfinished.length} 项未完成作业，按当前进度续做。`
        : '所有章节测验均已完成。';
    } else {
      statusEl.textContent = '可点击上方「继续托管」，或在下方重新配置。';
    }
  }

  // ---------- 2C. testDetail Transition Page ----------

  async function initTestDetailPage(token) {
    const pipe = getRunningPipeline('homework');
    if (!pipe) {
      unmountHud();
      return;
    }

    let cancelled = false;
    const ui = mountHud(
      getStageBadgeText(pipe),
      `
        <div class="ef-status" id="ef-td-status">正在读取测验状态…</div>
        <div class="ef-actions">
          <button class="ef-btn-primary ef-danger" id="ef-td-stop" type="button">暂停托管</button>
        </div>
        <div class="ef-foot">
          <span>暂停后自动保留断点</span>
          <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">v${VERSION} ↗</a>
        </div>
      `
    );
    const statusEl = ui.q('#ef-td-status');
    ui.q('#ef-td-stop').addEventListener('click', () => {
      cancelled = true;
      pausePipeline('user', '已在测验详情页暂停，进度已保存。');
      statusEl.textContent = '已暂停并保存断点。';
    });

    // Wait until testDetail's openExamDetail API hydrates either a real action button or submitted/review state
    const hydrateStart = Date.now();
    let btn = null;
    let btnText = '';
    let hasSubmittedBadge = false;
    while (Date.now() - hydrateStart < 14000) {
      if (cancelled || token !== currentRouteToken || !getRunningPipeline('homework')) return;
      btn = document.querySelector('.info-btn');
      btnText = (btn?.innerText || '').trim();
      const bodyTxt = document.body.innerText || '';
      hasSubmittedBadge = Boolean(
        document.querySelector('.status-submited, .status-submited-text, .item-view, .info-score-num') ||
        /查看解析|查看提交详情|查看报告|查看成绩|已提交|申请重做中/.test(bodyTxt)
      );
      if (btnText || hasSubmittedBadge) break;
      await sleep(250);
    }
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('homework')) return;
    await sleep(350);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('homework')) return;

    btn = document.querySelector('.info-btn');
    btnText = (btn?.innerText || '').trim();
    const hw = pipe.homework || {};
    const isActionBtn = /开始|继续|去答题|进入/.test(btnText);
    const isServerCompleted = /查看解析|查看提交详情|查看报告|查看成绩/.test(btnText) || (!isActionBtn && hasSubmittedBadge);

    if (isServerCompleted || hw.phase === 'returning') {
      const completedTasks = Array.from(new Set([...(hw.completedTasks || []), hw.currentTask || '当前测验']));
      savePipeline({ ...pipe, homework: { ...hw, phase: 'returning', completedTasks } });
      const restSec = Math.round(randomHumanDelay((pipe.config.hwRestMinSec || 5) * 1000, (pipe.config.hwRestMaxSec || 10) * 1000) / 1000);
      const okWait = await countdownWithCancel(
        restSec,
        () => cancelled || token !== currentRouteToken || !getRunningPipeline('homework'),
        (left) => { statusEl.textContent = `✓ 「${hw.currentTask || '当前测验'}」已提交！${left} 秒后返回任务列表…`; }
      );
      if (okWait && hw.returnUrl) location.href = hw.returnUrl;
      return;
    }

    // Prevent ping-pong bounce if examloop returned here without actually completing submission
    if (hw.phase === 'submitting' && isActionBtn) {
      const msg = `「${hw.currentTask || '当前测验'}」返回详情页后仍显示「${btnText}」，已自动暂停防止反复跳转，请核对交卷状态。`;
      statusEl.textContent = msg;
      pausePipeline('error', msg);
      return;
    }

    if (isActionBtn && btn) {
      statusEl.textContent = `即将进入「${hw.currentTask || '当前测验'}」作答页…`;
      await sleep(900);
      if (cancelled || token !== currentRouteToken || !getRunningPipeline('homework')) return;
      savePipeline({ ...pipe, homework: { ...hw, phase: 'answering' } });
      btn.click();

      // Watch for openExam navigation; if still stuck on testDetail after 12s, pause cleanly with reason
      const navStart = Date.now();
      while (Date.now() - navStart < 12000) {
        if (cancelled || token !== currentRouteToken) return;
        await sleep(400);
      }
      if (token === currentRouteToken && location.pathname.startsWith('/testDetail/')) {
        const msg = `点击「${btnText}」后未跳转至答题页，已暂停并保存断点，请检查网络或手动点一次按钮。`;
        statusEl.textContent = msg;
        pausePipeline('error', msg);
      }
    } else {
      statusEl.textContent = `未知详情页状态「${btnText || '无操作按钮'}」，已暂停并保存断点。`;
      pausePipeline('error', `测验详情页出现未知状态「${btnText || '无操作按钮'}」`);
    }
  }

  // =========================================================================
  // PART 3: ONE-CLICK CONTROL CENTER (knowledgeStudy) + MASTERY & STUDY PAGES
  // =========================================================================

  async function initKnowledgeStudyPage(token) {
    await waitForSelector('.item-top .item-title', 12000);
    if (token !== currentRouteToken) return;
    await sleep(600);
    if (token !== currentRouteToken) return;

    const ctx = extractCourseContext();
    const prefs = getPrefs();
    let nodes = scanKnowledgeStudyNodes();

    const getCourseSnapshot = (pipe = null) => {
      nodes = scanKnowledgeStudyNodes();
      const skipStudy = new Set(pipe?.study?.skippedNodes || []);
      const skipMastery = new Set(pipe?.mastery?.skippedNodes || []);
      const noQuizSet = getNoQuizSet(ctx.courseId);
      const isNoQuizNode = (n) =>
        (n.mastery == null || n.mastery === 0) &&
        (noQuizSet.has(n.nodeUid) || noQuizSet.has(n.title));
      const pendingStudy = nodes.filter((n) => n.studyPct < 100 && !skipStudy.has(n.nodeUid || n.title));
      const doneStudy = nodes.filter((n) => n.studyPct >= 100);
      const testable = nodes.filter((n) => !n.exempt && !isNoQuizNode(n));
      const doneMastery = testable.filter((n) => n.mastery >= MASTERY_DONE_THRESHOLD);
      const pendingMastery = testable.filter((n) => n.mastery < MASTERY_DONE_THRESHOLD && !skipMastery.has(n.title));
      return {
        totalNodes: nodes.length,
        pendingStudy,
        doneStudy,
        testable,
        doneMastery,
        pendingMastery,
        exemptCount: nodes.length - testable.length
      };
    };

    const teUrl = buildTaskAndExamUrl(ctx);
    const ui = mountHud(
      '就绪',
      `
        <div id="ef-ks-resume-slot"></div>
        <div class="ef-status" id="ef-ks-status"></div>
        <div class="ef-meta">
          <span id="ef-ks-counts"></span>
          <span id="ef-ks-sub-meta">随时可暂停</span>
        </div>
        <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-ks-bar"></div></div>
        <div class="ef-panel" id="ef-ks-stage-panel">
          <label class="ef-check-row">
            <span class="ef-check-left">
              <input type="checkbox" id="ef-st-study" ${prefs.stageStudy ? 'checked' : ''} />
              <span>1. 自动刷课</span>
            </span>
            <span class="ef-check-sub" id="ef-st-study-cnt"></span>
          </label>
          <label class="ef-check-row">
            <span class="ef-check-left">
              <input type="checkbox" id="ef-st-homework" ${prefs.stageHomework ? 'checked' : ''} />
              <span>2. 章节测验</span>
            </span>
            <span class="ef-check-sub">满分连刷</span>
          </label>
          <label class="ef-check-row">
            <span class="ef-check-left">
              <input type="checkbox" id="ef-st-mastery" ${prefs.stageMastery ? 'checked' : ''} />
              <span>3. 掌握度小测</span>
            </span>
            <span class="ef-check-sub" id="ef-st-mastery-cnt"></span>
          </label>
          <div class="ef-tip">先做章节测验可顺带拉满多数知识点掌握度，更省时。</div>
        </div>
        <div class="ef-panel" id="ef-ks-cfg-panel">
          <div class="ef-row" id="ef-row-speed">
            <span>视频倍速</span>
            <select id="ef-ks-speed">
              <option value="1" ${prefs.videoSpeed === 1 ? 'selected' : ''}>1.0x 原速</option>
              <option value="1.25" ${prefs.videoSpeed === 1.25 ? 'selected' : ''}>1.25x 轻快</option>
              <option value="1.5" ${prefs.videoSpeed === 1.5 ? 'selected' : ''}>1.5x · 推荐</option>
            </select>
          </div>
          <div class="ef-row" id="ef-row-preset">
            <span>作答间隔</span>
            <select id="ef-ks-preset">
              <option value="fast" ${prefs.masteryPreset === 'fast' ? 'selected' : ''}>快速（0.5–1.2s）</option>
              <option value="human" ${prefs.masteryPreset === 'human' ? 'selected' : ''}>拟真（1.0–3.5s · 推荐）</option>
              <option value="safe" ${prefs.masteryPreset === 'safe' ? 'selected' : ''}>稳妥（2.5–6.0s）</option>
            </select>
          </div>
          <div class="ef-row" id="ef-row-hw-submit">
            <span>章节交卷</span>
            <select id="ef-ks-hw-submit">
              <option value="auto" ${prefs.hwAutoSubmit ? 'selected' : ''}>满分自动交卷</option>
              <option value="manual" ${!prefs.hwAutoSubmit ? 'selected' : ''}>答完暂停核对</option>
            </select>
          </div>
        </div>
        <label class="ef-consent" id="ef-ks-consent-wrap">
          <input type="checkbox" id="ef-ks-consent" />
          <span>确认按已选阶段自动执行；章节测验仅在确认 100% 命中时自动交卷，遇验证自动暂停。</span>
        </label>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-ks-start" type="button"></button>
        </div>
        <div class="ef-log" id="ef-ks-log"></div>
        <div class="ef-foot">
          ${teUrl ? `<a class="ef-link" href="${teUrl}">章节测验页 →</a>` : '<span>全课 1,088 题直连</span>'}
          <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">EngForge v${VERSION} ↗</a>
        </div>
      `
    );

    const resumeSlot = ui.q('#ef-ks-resume-slot');
    const statusEl = ui.q('#ef-ks-status');
    const countsEl = ui.q('#ef-ks-counts');
    const barEl = ui.q('#ef-ks-bar');
    const stagePanel = ui.q('#ef-ks-stage-panel');
    const cfgPanel = ui.q('#ef-ks-cfg-panel');
    const ckStudy = ui.q('#ef-st-study');
    const ckMastery = ui.q('#ef-st-mastery');
    const ckHomework = ui.q('#ef-st-homework');
    const studyCntEl = ui.q('#ef-st-study-cnt');
    const masteryCntEl = ui.q('#ef-st-mastery-cnt');
    const rowSpeed = ui.q('#ef-row-speed');
    const rowPreset = ui.q('#ef-row-preset');
    const rowHwSubmit = ui.q('#ef-row-hw-submit');
    const speedSel = ui.q('#ef-ks-speed');
    const presetSel = ui.q('#ef-ks-preset');
    const hwSubmitSel = ui.q('#ef-ks-hw-submit');
    const consentWrap = ui.q('#ef-ks-consent-wrap');
    const consentBox = ui.q('#ef-ks-consent');
    const startBtn = ui.q('#ef-ks-start');
    const logBox = ui.q('#ef-ks-log');

    let cancelled = false;

    const readSelectedStagesAndConfig = () => {
      // Optimal order: study -> homework (raises 54 nodes to 96-98% mastery for free!) -> remaining mastery quizzes
      const stages = [];
      if (ckStudy.checked) stages.push('study');
      if (ckHomework.checked) stages.push('homework');
      if (ckMastery.checked) stages.push('mastery');

      const videoSpeed = parseFloat(speedSel.value) || 1.5;
      const preset = presetSel.value;
      let masteryMinSec = 1.0, masteryMaxSec = 2.4, hwMinSec = 1.5, hwMaxSec = 3.5;
      if (preset === 'fast') { masteryMinSec = 0.5; masteryMaxSec = 1.0; hwMinSec = 0.6; hwMaxSec = 1.2; }
      else if (preset === 'safe') { masteryMinSec = 2.5; masteryMaxSec = 4.5; hwMinSec = 3.0; hwMaxSec = 6.0; }
      const hwAutoSubmit = hwSubmitSel.value === 'auto';

      updatePrefs({
        stageStudy: ckStudy.checked,
        stageMastery: ckMastery.checked,
        stageHomework: ckHomework.checked,
        videoSpeed,
        masteryPreset: preset,
        masteryMinSec,
        masteryMaxSec,
        hwPreset: preset,
        hwMinSec,
        hwMaxSec,
        hwAutoSubmit
      });

      return {
        stages,
        config: {
          videoSpeed,
          masteryMinSec,
          masteryMaxSec,
          masteryRestMinSec: prefs.masteryRestMinSec || 3,
          masteryRestMaxSec: prefs.masteryRestMaxSec || 6,
          hwMinSec,
          hwMaxSec,
          hwRestMinSec: prefs.hwRestMinSec || 5,
          hwRestMaxSec: prefs.hwRestMaxSec || 10,
          hwAutoSubmit,
          maxAttempts: 2
        }
      };
    };

    const renderResumeCard = () => {
      const p = getPipeline();
      if (!p || p.status !== 'paused' || (p.courseId && ctx.courseId && p.courseId !== ctx.courseId)) {
        resumeSlot.innerHTML = '';
        return;
      }
      resumeSlot.innerHTML = buildResumeCardHtml(p, 'ef-ks-resume-btn', 'ef-ks-discard-btn');
      ui.q('#ef-ks-resume-btn')?.addEventListener('click', async () => {
        const latest = getPipeline();
        if (!latest) return;
        const resumed = savePipeline({ ...latest, status: 'running', pauseReason: '', pauseMessage: '' });
        cancelled = false;
        refreshUi();
        await driveCurrentStageFromKnowledgeStudy(resumed);
      });
      ui.q('#ef-ks-discard-btn')?.addEventListener('click', () => {
        clearPipeline();
        renderResumeCard();
        refreshUi();
        statusEl.textContent = '已清除上次断点，可重新选择阶段启动。';
      });
    };

    const refreshUi = () => {
      const active = getRunningPipeline();
      const snap = getCourseSnapshot(active);

      studyCntEl.textContent = snap.pendingStudy.length ? `待学 ${snap.pendingStudy.length} 节` : '已 100%';
      masteryCntEl.textContent = snap.pendingMastery.length ? `待测 ${snap.pendingMastery.length} 节` : '已满';
      countsEl.textContent = `必学 ${snap.doneStudy.length}/${snap.totalNodes} · 掌握度 ${snap.doneMastery.length}/${snap.testable.length}`;

      const totalWork = snap.totalNodes + snap.testable.length;
      const totalDone = snap.doneStudy.length + snap.doneMastery.length;
      barEl.style.width = `${totalWork ? Math.round((totalDone / totalWork) * 100) : 0}%`;

      rowSpeed.style.display = ckStudy.checked ? 'flex' : 'none';
      rowPreset.style.display = (ckMastery.checked || ckHomework.checked) ? 'flex' : 'none';
      rowHwSubmit.style.display = ckHomework.checked ? 'flex' : 'none';

      stagePanel.style.display = active ? 'none' : 'block';
      cfgPanel.style.display = active ? 'none' : 'block';
      consentWrap.style.display = active ? 'none' : 'flex';

      const selectedCount = (ckStudy.checked ? 1 : 0) + (ckMastery.checked ? 1 : 0) + (ckHomework.checked ? 1 : 0);

      if (active) {
        ui.badge.textContent = getStageBadgeText(active);
        startBtn.textContent = '暂停托管';
        startBtn.classList.add('ef-danger');
        startBtn.disabled = false;
      } else {
        const pausedNow = getPipeline()?.status === 'paused';
        ui.badge.textContent = pausedNow
          ? '已暂停'
          : (snap.pendingStudy.length + snap.pendingMastery.length) > 0
            ? '可托管'
            : '已达标';
        startBtn.classList.remove('ef-danger');
        startBtn.textContent = selectedCount > 1
          ? `一键全自动托管（${selectedCount} 阶段）`
          : selectedCount === 1
            ? `开始${ckStudy.checked ? '自动刷课' : ckHomework.checked ? '章节测验连刷' : '掌握度小测'}`
            : '请至少勾选 1 个阶段';
        startBtn.disabled = selectedCount === 0 || !consentBox.checked;
      }
      renderResumeCard();
    };

    [ckStudy, ckMastery, ckHomework, speedSel, presetSel, hwSubmitSel].forEach((el) => {
      el.addEventListener('change', () => {
        readSelectedStagesAndConfig();
        refreshUi();
      });
    });
    consentBox.addEventListener('change', refreshUi);

    const driveCurrentStageFromKnowledgeStudy = async (curPipe) => {
      if (!curPipe || curPipe.status !== 'running' || cancelled || token !== currentRouteToken) return;
      const stage = getCurrentStage(curPipe);
      const snap = getCourseSnapshot(curPipe);

      if (stage === 'study') {
        const pending = snap.pendingStudy;
        if (!pending.length) {
          const incompleteStudy = snap.nodes.filter((n) => n.studyPct < 100);
          if (incompleteStudy.length > 0) {
            const names = incompleteStudy.slice(0, 4).map((n) => `${n.title}(${n.studyPct}%)`).join('、');
            appendHudLog(logBox, `⚠ 刷课阶段已结束（${snap.doneStudy.length}/${snap.totalNodes} 节 100%），跳过 ${incompleteStudy.length} 节：${names}`, false);
          } else {
            appendHudLog(logBox, `✓ 刷课阶段已全部完成（${snap.doneStudy.length}/${snap.totalNodes} 节 100%）`, true);
          }
          const adv = completeCurrentStageOrFinish(curPipe);
          if (adv.done) {
            statusEl.textContent = incompleteStudy.length > 0
              ? `托管已结束：必学完成 ${snap.doneStudy.length}/${snap.totalNodes} 节，剩 ${incompleteStudy.length} 节未满。`
              : `✓ 全自动托管已完成！全部 ${snap.totalNodes} 个知识点必学进度已达 100%。`;
            refreshUi();
            return;
          }
          statusEl.textContent = incompleteStudy.length > 0
            ? `刷课阶段已结束（完成 ${snap.doneStudy.length}/${snap.totalNodes}），即将进入：${STAGE_LABELS[adv.nextStage]}…`
            : `✓ 自动刷课已完成，即将进入下一阶段：${STAGE_LABELS[adv.nextStage]}…`;
          await sleep(1000);
          await driveCurrentStageFromKnowledgeStudy(adv.pipeline);
          return;
        }

        const queue = pending.map((n) => ({ nodeUid: n.nodeUid, title: n.title }));
        const next = pending[0];
        const retryMap = { ...(curPipe.study?.retryCount || {}) };
        const rk = next.nodeUid || next.title;
        const tries = (retryMap[rk] || 0) + 1;
        if (tries > 2) {
          const nextSkipped = Array.from(new Set([...(curPipe.study?.skippedNodes || []), rk]));
          const updated = savePipeline({ ...curPipe, study: { ...curPipe.study, skippedNodes: nextSkipped, queue: queue.slice(1) } });
          appendHudLog(logBox, `⚠ 跳过多次未更新进度的节点：${next.title}`, false);
          await driveCurrentStageFromKnowledgeStudy(updated);
          return;
        }
        retryMap[rk] = tries;

        savePipeline({
          ...curPipe,
          courseId: ctx.courseId || curPipe.courseId,
          classId: ctx.classId || curPipe.classId,
          mapUid: ctx.mapUid || curPipe.mapUid,
          study: {
            ...curPipe.study,
            queue,
            retryCount: retryMap,
            currentNodeUid: next.nodeUid,
            currentNodeTitle: next.title,
            returnUrl: location.href
          }
        });

        statusEl.textContent = `待学 ${pending.length} 节，正在进入「${next.title}」（当前 ${next.studyPct}%）…`;
        appendHudLog(logBox, `→ 进入刷课节点：${next.title}（${next.studyPct}%）`, true);
        refreshUi();

        if (next.nodeUid && ctx.courseId && ctx.classId) {
          location.href = buildLearnPageUrl({ ...ctx, courseId: ctx.courseId, classId: ctx.classId }, next.nodeUid);
        } else {
          next.titleEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          await sleep(300);
          next.titleEl.click();
        }
        return;
      }

      if (stage === 'mastery') {
        const pending = snap.pendingMastery;
        if (!pending.length) {
          const remainingUntested = snap.testable.filter((n) => n.mastery < MASTERY_DONE_THRESHOLD);
          if (remainingUntested.length > 0) {
            const detail = remainingUntested.map((n) => `${n.title}(${n.mastery}%)`).join('、');
            appendHudLog(logBox, `⚠ 掌握度已达标 ${snap.doneMastery.length}/${snap.testable.length} 节，未达 95% 已跳过 ${remainingUntested.length} 节：${detail}`, false);
          } else {
            appendHudLog(logBox, `✓ 掌握度阶段已全部拉满（${snap.doneMastery.length}/${snap.testable.length} 节）`, true);
          }
          const adv = completeCurrentStageOrFinish(curPipe);
          if (adv.done) {
            statusEl.textContent = remainingUntested.length > 0
              ? `托管已结束：掌握度达标 ${snap.doneMastery.length}/${snap.testable.length} 节，剩 ${remainingUntested.length} 节未达 95%（${remainingUntested.map((n) => n.title).join('、')}）。`
              : `✓ 全自动托管已完成！全部可测知识点掌握度已拉满。`;
            refreshUi();
            return;
          }
          statusEl.textContent = remainingUntested.length > 0
            ? `掌握度阶段已结束（达标 ${snap.doneMastery.length}/${snap.testable.length}），即将进入：${STAGE_LABELS[adv.nextStage]}…`
            : `✓ 掌握度已全部拉满，即将进入下一阶段：${STAGE_LABELS[adv.nextStage]}…`;
          await sleep(1000);
          await driveCurrentStageFromKnowledgeStudy(adv.pipeline);
          return;
        }

        const next = pending[0];
        savePipeline({
          ...curPipe,
          courseId: ctx.courseId || curPipe.courseId,
          classId: ctx.classId || curPipe.classId,
          mapUid: ctx.mapUid || curPipe.mapUid,
          mastery: {
            ...curPipe.mastery,
            returnUrl: location.href,
            masteryHistoryUrl: '',
            tempAnswers: {},
            currentNode: { title: next.title, attempts: 0, lastMastery: next.mastery, lastAttemptPerfect: false, phase: 'entering_learn' }
          }
        });
        statusEl.textContent = `待测 ${pending.length} 节，正在进入「${next.title}」（当前 ${next.mastery}%）…`;
        appendHudLog(logBox, `→ 进入掌握度测验：${next.title}（${next.mastery}%）`, true);
        refreshUi();

        next.titleEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        await sleep(350);
        if (cancelled || token !== currentRouteToken) return;
        next.titleEl.click();
        return;
      }

      if (stage === 'homework') {
        const targetTe = buildTaskAndExamUrl({
          courseId: ctx.courseId || curPipe.courseId,
          classId: ctx.classId || curPipe.classId,
          mapUid: ctx.mapUid || curPipe.mapUid
        });
        statusEl.textContent = '正在前往章节测验任务页…';
        appendHudLog(logBox, '→ 跳转至章节测验列表页继续全自动连刷', true);
        await sleep(900);
        if (!cancelled && token === currentRouteToken && targetTe) location.href = targetTe;
      }
    };

    startBtn.addEventListener('click', async () => {
      if (getRunningPipeline()) {
        cancelled = true;
        pausePipeline('user', '已在课程总览页暂停，进度已保存。');
        statusEl.textContent = '已暂停全自动托管并保存断点，随时可一键继续。';
        appendHudLog(logBox, '用户手动暂停（断点已保存）', false);
        refreshUi();
        return;
      }

      const { stages, config } = readSelectedStagesAndConfig();
      if (!stages.length) {
        statusEl.textContent = '请至少勾选一个需要执行的阶段。';
        return;
      }
      if (!consentBox.checked) {
        statusEl.textContent = '请先勾选上方知情同意确认框。';
        return;
      }

      startBtn.disabled = true;
      if (stages.includes('mastery') || stages.includes('homework')) {
        statusEl.textContent = '正在同步全课静态题库（1,088 题）…';
        try {
          const loaded = await loadAllBanks(false);
          appendHudLog(logBox, `✓ 全课静态题库就绪（共 ${loaded.totalUnique} 题）`, true);
        } catch (err) {
          statusEl.textContent = `题库加载失败：${err.message || err}`;
          refreshUi();
          return;
        }
      }

      cancelled = false;
      const pipe = createPipeline({ stages, scope: 'full', ctx, config });
      refreshUi();
      await driveCurrentStageFromKnowledgeStudy(pipe);
    });

    refreshUi();

    const activePipe = getRunningPipeline();
    if (activePipe) {
      const stage = getCurrentStage(activePipe);
      const doneStudy = activePipe.study?.completedNodes?.length || 0;
      const doneMastery = activePipe.mastery?.completedNodes?.length || 0;
      if (doneStudy) appendHudLog(logBox, `本次已刷课 ${doneStudy} 节`, true);
      if (doneMastery) appendHudLog(logBox, `本次已拉满掌握度 ${doneMastery} 节`, true);

      const waitSec = stage === 'mastery' && doneMastery > 0
        ? Math.round(randomHumanDelay((activePipe.config.masteryRestMinSec || 3) * 1000, (activePipe.config.masteryRestMaxSec || 6) * 1000) / 1000)
        : 2;
      const okWait = await countdownWithCancel(
        waitSec,
        () => cancelled || token !== currentRouteToken || !getRunningPipeline(),
        (left) => { statusEl.textContent = `${getStageBadgeText(activePipe)} · ${left} 秒后继续…`; }
      );
      if (okWait) {
        const freshPipe = getRunningPipeline();
        if (freshPipe) await driveCurrentStageFromKnowledgeStudy(freshPipe);
      }
    } else {
      const snap = getCourseSnapshot();
      const paused = getPipeline();
      if (paused && paused.status === 'paused') {
        statusEl.textContent = '可点击上方「继续托管」，或在下方重新选择阶段。';
      } else {
        statusEl.textContent = (snap.pendingStudy.length || snap.pendingMastery.length)
          ? '自动完成未学完的必学课、章节作业与掌握度小测。'
          : '所有知识点必学进度与掌握度均已达标，可继续完成剩余章节测验。';
      }
    }
  }

  // ---------- 3B. learnPage (Study Required Resources + Mastery Entry) ----------

  async function initLearnPage(token) {
    await waitForSelector('.point-title-text, .simplified-mastery, .resources-section', 12000);
    if (token !== currentRouteToken) return;
    await sleep(600);
    if (token !== currentRouteToken) return;

    const ctx = extractCourseContext();
    const prefs = getPrefs();
    const pipe = getRunningPipeline();
    const activeStage = pipe ? getCurrentStage(pipe) : '';

    const readNodeState = () => {
      const title = (document.querySelector('.point-title-text')?.innerText || '').trim() || '当前知识点';
      const masteryTitle = (document.querySelector('.simplified-mastery__title')?.innerText || '').trim();
      const pctText = (document.querySelector('.simplified-mastery__percent')?.innerText || '').trim();
      const pctMatch = pctText.match(/(\d+)/);
      const mastery = pctMatch ? parseInt(pctMatch[1], 10) : null;
      const actionBtn = document.querySelector('.simplified-mastery__action');
      const actionText = (actionBtn?.innerText || '').trim();
      const canTest = Boolean(actionBtn && !actionBtn.disabled && /去提升|去练习/.test(actionText));
      const isExempt = masteryTitle.includes('免考');
      const reqList = scanRequiredResourcesOnLearnPage();
      const reqPending = reqList.filter((r) => !r.finished).length;
      return { title, masteryTitle, mastery, actionBtn, actionText, canTest, isExempt, reqTotal: reqList.length, reqPending };
    };

    const ksUrl = buildKnowledgeStudyUrl(ctx);
    let cancelled = false;

    // MODE A: Running Pipeline Stage 1 (Auto-Study Required Resources)
    if (pipe && activeStage === 'study') {
      const nodeTitle = readNodeState().title || pipe.study?.currentNodeTitle || '当前知识点';
      const remainingQueue = pipe.study?.queue || [];
      const doneNodesCount = pipe.study?.completedNodes?.length || 0;

      const ui = mountHud(
        getStageBadgeText(pipe),
        `
          <div class="ef-status" id="ef-lp-status">正在扫描「${escapeHtml(nodeTitle)}」必学资源…</div>
          <div class="ef-meta">
            <span id="ef-lp-meta">已完成 ${doneNodesCount} 节 · 剩 ${remainingQueue.length} 节</span>
            <span>${pipe.config.videoSpeed || 1.5}x 静音</span>
          </div>
          <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-lp-bar"></div></div>
          <div class="ef-actions">
            <button class="ef-btn-primary ef-danger" id="ef-lp-pause" type="button">暂停托管</button>
          </div>
          <div class="ef-log" id="ef-lp-log"></div>
          <div class="ef-foot">
            <span>防息屏保活运行 · 锁屏会暂停平台计时</span>
            <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">v${VERSION} ↗</a>
          </div>
        `
      );

      const statusEl = ui.q('#ef-lp-status');
      const barEl = ui.q('#ef-lp-bar');
      const logBox = ui.q('#ef-lp-log');
      const pauseBtn = ui.q('#ef-lp-pause');

      pauseBtn.addEventListener('click', () => {
        cancelled = true;
        const v = document.querySelector('#videoContStudy video, video');
        if (v) try { v.pause(); } catch {}
        pausePipeline('user', `已暂停于知识点「${nodeTitle}」，点击继续将从此节点续播。`);
        lastDispatchedKey = '';
        dispatchRoute();
      });

      const res = await studyCurrentNodeRequiredResources({
        speed: pipe.config.videoSpeed || 1.5,
        isCancelled: () => cancelled || token !== currentRouteToken || !getRunningPipeline('study'),
        onStatus: (msg) => { statusEl.textContent = msg; },
        onProgress: (pct) => { barEl.style.width = `${Math.min(100, Math.max(0, pct))}%`; },
        onLog: (msg, ok) => appendHudLog(logBox, msg, ok),
        onBlocked: (reason) => {
          cancelled = true;
          pausePipeline('captcha', reason);
          lastDispatchedKey = '';
          dispatchRoute();
        },
        onItemDone: () => {
          const curP = getRunningPipeline('study');
          if (curP) {
            savePipeline({
              ...curP,
              study: {
                ...curP.study,
                completedResources: (curP.study.completedResources || 0) + 1
              }
            });
          }
        }
      });

      if (res.stopped || res.blocked || cancelled || token !== currentRouteToken) return;
      const latestPipe = getRunningPipeline('study');
      if (!latestPipe) return;

      const curUid = ctx.nodeUid || latestPipe.study.currentNodeUid;
      const nextQueue = (latestPipe.study.queue || []).filter((item) => item.nodeUid !== curUid && item.title !== nodeTitle);
      const nextCompleted = Array.from(new Set([...(latestPipe.study.completedNodes || []), nodeTitle]));

      if (latestPipe.scope === 'single-study') {
        completeCurrentStageOrFinish({ ...latestPipe, study: { ...latestPipe.study, completedNodes: nextCompleted, queue: [] } });
        statusEl.textContent = `✓ 本节「${nodeTitle}」所有必学资源已全部学习完成！`;
        pauseBtn.textContent = '本节已完成';
        pauseBtn.classList.remove('ef-danger');
        pauseBtn.disabled = true;
        return;
      }

      const nextNode = nextQueue[0];
      savePipeline({
        ...latestPipe,
        study: {
          ...latestPipe.study,
          queue: nextQueue,
          completedNodes: nextCompleted,
          currentNodeUid: nextNode?.nodeUid || '',
          currentNodeTitle: nextNode?.title || ''
        }
      });

      const okWait = await countdownWithCancel(
        2,
        () => cancelled || token !== currentRouteToken || !getRunningPipeline('study'),
        (left) => {
          statusEl.textContent = nextNode
            ? `✓ 「${nodeTitle}」必学资源已完成！${left} 秒后进入「${nextNode.title}」…`
            : `✓ 「${nodeTitle}」已完成！${left} 秒后返回课程页核验全部学习进度…`;
        }
      );
      if (!okWait) return;

      if (nextNode && nextNode.nodeUid) {
        location.href = buildLearnPageUrl(latestPipe, nextNode.nodeUid);
      } else {
        location.href = latestPipe.study.returnUrl || buildKnowledgeStudyUrl(latestPipe);
      }
      return;
    }

    // MODE B: Running Pipeline Stage 2 (Mastery Quiz Auto-Runner)
    if (pipe && activeStage === 'mastery') {
      const ui = mountHud(
        getStageBadgeText(pipe),
        `
          <div class="ef-status" id="ef-lp-status">正在读取当前节点掌握度信息…</div>
          <div class="ef-actions">
            <button class="ef-btn-primary ef-danger" id="ef-lp-stop" type="button">暂停托管</button>
          </div>
        `
      );
      const statusEl = ui.q('#ef-lp-status');
      ui.q('#ef-lp-stop').addEventListener('click', () => {
        cancelled = true;
        pausePipeline('user', '已在学习页暂停掌握度连刷，进度已保存。');
        statusEl.textContent = '已暂停并保存断点。';
      });

      let latest = readNodeState();
      for (let i = 0; i < 20 && !latest.canTest && !latest.isExempt; i++) {
        await sleep(250);
        if (cancelled || token !== currentRouteToken) return;
        latest = readNodeState();
      }
      await sleep(350);
      if (cancelled || token !== currentRouteToken) return;
      latest = readNodeState();

      if (latest.isExempt || !latest.canTest || (latest.mastery != null && latest.mastery >= MASTERY_DONE_THRESHOLD)) {
        const alreadyDone = latest.mastery != null && latest.mastery >= MASTERY_DONE_THRESHOLD;
        if (!alreadyDone && !latest.isExempt && !latest.canTest) {
          // Confirmed non-exempt node with zero questions on platform (e.g. 机器人编程 qpNum=0)
          markNodeNoQuiz(ctx.courseId, ctx.nodeUid, latest.title);
        }
        statusEl.textContent = alreadyDone
          ? `✓ 「${latest.title}」掌握度已达 ${latest.mastery}%，正在继续…`
          : `跳过「${latest.title}」（${latest.isExempt ? '免考' : '本节暂无小测题目'}）…`;

        if (pipe.scope === 'single-mastery') {
          completeCurrentStageOrFinish(pipe);
          return;
        }
        const ms = pipe.mastery || {};
        const nextSkipped = alreadyDone ? (ms.skippedNodes || []) : Array.from(new Set([...(ms.skippedNodes || []), latest.title]));
        const nextCompleted = alreadyDone ? Array.from(new Set([...(ms.completedNodes || []), latest.title])) : (ms.completedNodes || []);
        savePipeline({ ...pipe, mastery: { ...ms, skippedNodes: nextSkipped, completedNodes: nextCompleted, currentNode: null } });
        await sleep(800);
        if (!cancelled && token === currentRouteToken && ms.returnUrl) location.href = ms.returnUrl;
        return;
      }

      unmarkNodeNoQuiz(ctx.courseId, ctx.nodeUid, latest.title);

      statusEl.textContent = `「${latest.title}」当前掌握度 ${latest.mastery ?? 0}%，正在进入测验…`;
      savePipeline({
        ...pipe,
        mastery: {
          ...pipe.mastery,
          currentNode: { ...(pipe.mastery?.currentNode || {}), title: latest.title, lastMastery: latest.mastery ?? 0, phase: 'entering_history' }
        }
      });
      await sleep(600);
      if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
      latest.actionBtn.click();
      return;
    }

    // MODE C: Standalone learnPage Controls (+ Instant Resume Card if Pipeline is Paused)
    const nodeInfo = readNodeState();
    const pausedPipe = getPipeline();
    const hasPausedHere = pausedPipe && pausedPipe.status === 'paused' && (!pausedPipe.courseId || !ctx.courseId || pausedPipe.courseId === ctx.courseId);
    const ui = mountHud(
      hasPausedHere ? '已暂停' : (nodeInfo.mastery != null ? `掌握度 ${nodeInfo.mastery}%` : '学习页'),
      `
        <div id="ef-lp-resume-slot"></div>
        <div class="ef-status" id="ef-lp-status"></div>
        <div class="ef-progress-track" id="ef-lp-prog-wrap" style="display:none"><div class="ef-progress-bar" id="ef-lp-bar"></div></div>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-lp-study-btn" type="button">刷本节必学</button>
          <button class="ef-btn-secondary" id="ef-lp-quiz-btn" type="button" disabled>刷满掌握度</button>
        </div>
        <div class="ef-log" id="ef-lp-log"></div>
        <div class="ef-foot">
          ${ksUrl ? `<a class="ef-link" href="${ksUrl}">← 返回一键托管</a>` : '<span>全课 1,088 题直连</span>'}
          <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">EngForge v${VERSION} ↗</a>
        </div>
      `
    );

    const resumeSlot = ui.q('#ef-lp-resume-slot');
    const statusEl = ui.q('#ef-lp-status');
    const progWrap = ui.q('#ef-lp-prog-wrap');
    const barEl = ui.q('#ef-lp-bar');
    const studyBtn = ui.q('#ef-lp-study-btn');
    const quizBtn = ui.q('#ef-lp-quiz-btn');
    const logBox = ui.q('#ef-lp-log');

    const renderLearnResumeCard = () => {
      const p = getPipeline();
      if (!p || p.status !== 'paused' || (p.courseId && ctx.courseId && p.courseId !== ctx.courseId)) {
        resumeSlot.innerHTML = '';
        return;
      }
      resumeSlot.innerHTML = buildResumeCardHtml(p, 'ef-lp-resume-btn', 'ef-lp-discard-btn');
      ui.q('#ef-lp-resume-btn')?.addEventListener('click', () => {
        const latest = getPipeline();
        if (!latest) return;
        const resumed = savePipeline({ ...latest, status: 'running', pauseReason: '', pauseMessage: '' });
        if (getCurrentStage(resumed) === 'study' && (!resumed.study?.currentNodeUid || resumed.study.currentNodeUid === ctx.nodeUid)) {
          lastDispatchedKey = '';
          dispatchRoute();
        } else {
          navigateToPipelineStage(resumed);
        }
      });
      ui.q('#ef-lp-discard-btn')?.addEventListener('click', () => {
        clearPipeline();
        renderLearnResumeCard();
      });
    };
    renderLearnResumeCard();

    let localStudyRunning = false;
    const learnEnteredAt = Date.now();

    const standaloneSync = () => {
      if (localStudyRunning) return;
      const cur = readNodeState();
      const pausedNow = getPipeline()?.status === 'paused';
      ui.badge.textContent = pausedNow ? '已暂停' : (cur.mastery != null ? `掌握度 ${cur.mastery}%` : '学习页');
      if (cur.reqTotal > 0) {
        studyBtn.textContent = cur.reqPending > 0 ? `刷本节必学（剩 ${cur.reqPending}）` : '本节必学已满';
        studyBtn.disabled = cur.reqPending === 0;
      } else {
        studyBtn.textContent = '刷本节必学';
        studyBtn.disabled = false;
      }
      if (cur.canTest) {
        unmarkNodeNoQuiz(ctx.courseId, ctx.nodeUid, cur.title);
        quizBtn.textContent = cur.isExempt ? '做免考练习' : '刷满掌握度';
        quizBtn.disabled = false;
      } else if (cur.isExempt) {
        quizBtn.textContent = '本节免考';
        quizBtn.disabled = true;
      } else if (Date.now() - learnEnteredAt > 4000) {
        markNodeNoQuiz(ctx.courseId, ctx.nodeUid, cur.title);
        quizBtn.textContent = '本节无小测';
        quizBtn.disabled = true;
      } else {
        quizBtn.textContent = '检测中…';
        quizBtn.disabled = true;
      }
      statusEl.textContent = `「${cur.title}」必学待完成 ${cur.reqPending}/${cur.reqTotal}${cur.mastery != null ? ` · 掌握度 ${cur.mastery}%` : ''}`;
    };

    const lpPoll = setInterval(() => {
      if (token !== currentRouteToken) {
        clearInterval(lpPoll);
        return;
      }
      standaloneSync();
    }, 800);

    studyBtn.addEventListener('click', async () => {
      if (localStudyRunning) {
        cancelled = true;
        const v = document.querySelector('#videoContStudy video, video');
        if (v) try { v.pause(); } catch {}
        studyBtn.disabled = true;
        return;
      }
      localStudyRunning = true;
      cancelled = false;
      progWrap.style.display = 'block';
      logBox.style.display = 'block';
      logBox.innerHTML = '';
      studyBtn.textContent = '停止刷课';
      studyBtn.classList.add('ef-danger');
      quizBtn.disabled = true;

      const res = await studyCurrentNodeRequiredResources({
        speed: prefs.videoSpeed || 1.5,
        isCancelled: () => cancelled || token !== currentRouteToken,
        onStatus: (msg) => { statusEl.textContent = msg; },
        onProgress: (pct) => { barEl.style.width = `${pct}%`; },
        onLog: (msg, ok) => appendHudLog(logBox, msg, ok),
        onBlocked: (reason) => {
          cancelled = true;
          statusEl.textContent = `⚠ ${reason}`;
          appendHudLog(logBox, `⚠ ${reason}`, false);
        }
      });

      localStudyRunning = false;
      studyBtn.classList.remove('ef-danger');
      if (res.ok) statusEl.textContent = '✓ 本节所有必学资源已全部学习完成！';
      else if (res.stopped && !res.blocked) statusEl.textContent = '已停止本节自动刷课。';
      standaloneSync();
    });

    quizBtn.addEventListener('click', () => {
      loadAllBanks(false).catch(() => {});
      const cur = readNodeState();
      if (!cur.canTest) return;
      const singlePipe = createPipeline({
        stages: ['mastery'],
        scope: 'single-mastery',
        ctx,
        config: {
          videoSpeed: prefs.videoSpeed,
          masteryMinSec: prefs.masteryMinSec,
          masteryMaxSec: prefs.masteryMaxSec,
          masteryRestMinSec: prefs.masteryRestMinSec,
          masteryRestMaxSec: prefs.masteryRestMaxSec,
          maxAttempts: 2
        }
      });
      savePipeline({
        ...singlePipe,
        mastery: {
          ...singlePipe.mastery,
          returnUrl: location.href,
          currentNode: { title: cur.title, attempts: 0, lastMastery: cur.mastery ?? 0, lastAttemptPerfect: false, phase: 'entering_history' }
        }
      });
      cur.actionBtn.click();
    });

    standaloneSync();
  }

  // ---------- 3C. masteryHistory Page ----------

  async function initMasteryHistoryPage(token) {
    const pipe = getRunningPipeline('mastery');
    if (!pipe) {
      unmountHud();
      return;
    }

    let cancelled = false;
    const ui = mountHud(
      getStageBadgeText(pipe),
      `
        <div class="ef-status" id="ef-mh-status">正在读取当前节点掌握度…</div>
        <div class="ef-actions">
          <button class="ef-btn-primary ef-danger" id="ef-mh-stop" type="button">暂停托管</button>
        </div>
      `
    );
    const statusEl = ui.q('#ef-mh-status');
    ui.q('#ef-mh-stop').addEventListener('click', () => {
      cancelled = true;
      pausePipeline('user', '已在掌握度记录页暂停，进度已保存。');
      statusEl.textContent = '已暂停并保存断点。';
    });

    await waitForSelector('.improve-btn', 12000);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
    await sleep(1000);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;

    const ms = pipe.mastery || {};
    const nodeTitle = (document.querySelector('.title-content')?.innerText || '').trim() || ms.currentNode?.title || '当前知识点';
    const rateText = (document.querySelector('.charts-label-rate')?.innerText || '').trim();
    const rateMatch = rateText.match(/(\d+)/);
    const maxMastery = rateMatch ? parseInt(rateMatch[1], 10) : 0;
    const attempts = ms.currentNode?.attempts || 0;
    const maxAttempts = pipe.config.maxAttempts || 2;
    const lastPerfect = Boolean(ms.currentNode?.lastAttemptPerfect);

    const updatedPipe = savePipeline({ ...pipe, mastery: { ...ms, masteryHistoryUrl: location.href } });

    const isDone = lastPerfect || maxMastery >= MASTERY_DONE_THRESHOLD;
    if (isDone || attempts >= maxAttempts) {
      statusEl.textContent = isDone
        ? `✓ 「${nodeTitle}」已刷满（最高掌握度 ${maxMastery}%）！`
        : `「${nodeTitle}」已完成 ${attempts} 次尝试（最高 ${maxMastery}%），继续下一项…`;

      if (updatedPipe.scope === 'single-mastery') {
        completeCurrentStageOrFinish(updatedPipe);
        await sleep(900);
        if (!cancelled && token === currentRouteToken && ms.returnUrl) location.href = ms.returnUrl;
        return;
      }

      const nextCompleted = isDone
        ? Array.from(new Set([...(ms.completedNodes || []), nodeTitle]))
        : (ms.completedNodes || []);
      const nextSkipped = isDone
        ? (ms.skippedNodes || [])
        : Array.from(new Set([...(ms.skippedNodes || []), nodeTitle]));

      savePipeline({
        ...updatedPipe,
        mastery: { ...updatedPipe.mastery, completedNodes: nextCompleted, skippedNodes: nextSkipped, currentNode: null, tempAnswers: {} }
      });
      await sleep(900);
      if (!cancelled && token === currentRouteToken && ms.returnUrl) location.href = ms.returnUrl;
      return;
    }

    const nextAttempt = attempts + 1;
    statusEl.textContent = `「${nodeTitle}」当前 ${maxMastery}%，正在开始第 ${nextAttempt} 次测验…`;
    savePipeline({
      ...updatedPipe,
      mastery: {
        ...updatedPipe.mastery,
        currentNode: { ...(ms.currentNode || {}), title: nodeTitle, attempts: nextAttempt, lastMastery: maxMastery, lastAttemptPerfect: false, phase: 'taking' }
      }
    });
    await sleep(800);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
    document.querySelector('.improve-btn')?.click();
  }

  // ---------- 3D. studentexamcomh5.zhihuishu.com/studentReviewTestOrExam/* ----------

  function isElementVisibleInRoot(el, root) {
    try {
      let cur = el;
      while (cur && cur !== root) {
        const st = getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      return true;
    } catch {
      return true;
    }
  }

  function detectMasteryQuestionDom() {
    const root = document.querySelector('.questionContent');
    if (!root) return null;

    const sortEl = root.querySelector('.questionName .letterSortNum');
    const titleEl = root.querySelector('.questionName .centent-pre');
    const typeText = (sortEl?.textContent || '').trim();
    const titleText = extractElementText(titleEl);

    let type = null;
    if (typeText.includes('单选')) type = 'single';
    else if (typeText.includes('多选')) type = 'multiple';
    else if (typeText.includes('判断')) type = 'judgement';
    else if (typeText.includes('填空') || typeText.includes('问答') || typeText.includes('简答') || typeText.includes('计算') || typeText.includes('分析')) type = 'completion';

    const sortMatch = typeText.match(/^(\d+)[.、．]/);
    const sortNum = sortMatch ? Number(sortMatch[1]) : null;

    const radioEls = Array.from(root.querySelectorAll('.radio-view li'));
    const checkboxEls = Array.from(root.querySelectorAll('.checkbox-views label.el-checkbox'));
    const rawFills = Array.from(root.querySelectorAll('.fillAnswer input, .fillAnswer textarea, .input-view input, .input-view textarea'));
    const fillEls = Array.from(new Set(rawFills)).filter((el) => isElementVisibleInRoot(el, root));

    if (!type) {
      if (checkboxEls.length) type = 'multiple';
      else if (fillEls.length) type = 'completion';
      else if (radioEls.length === 2 && radioEls.every((el) => judgePolarity(extractElementText(el)) !== null)) type = 'judgement';
      else if (radioEls.length) type = 'single';
    }

    return { root, type, typeText, titleText, sortNum, radioEls, checkboxEls, fillEls };
  }

  function getMasteryOptionText(el) {
    const stem = el.querySelector('.stem, .preStyle');
    if (stem) return extractElementText(stem);
    return removeOptionPrefix(extractElementText(el));
  }

  function getMasterySheetItems() {
    return Array.from(document.querySelectorAll('.font-sec-style-node'))
      .filter((el) => /^\d+$/.test((el.textContent || '').trim()))
      .map((btn, idx) => ({
        idx,
        sortNum: Number(btn.textContent.trim()),
        btn,
        answered: !btn.parentElement?.classList.contains('no-answer')
      }));
  }

  function syncMasteryPreInputVue(fillEls, fillList) {
    if (!fillEls.length) return;
    try {
      const host = fillEls[0].closest('.el-input, .el-textarea');
      const vm = host?.__vue__?.$parent;
      if (!vm) return;
      if (Array.isArray(vm.preData) && typeof vm.keyups === 'function') {
        let needsEmit = false;
        for (let i = 0; i < Math.min(vm.preData.length, fillList.length); i++) {
          const want = String(fillList[i] ?? '');
          if (vm.preData[i] && vm.preData[i].content !== want) {
            if (typeof vm.$set === 'function') vm.$set(vm.preData[i], 'content', want);
            else vm.preData[i].content = want;
            needsEmit = true;
          }
        }
        // Always ensure PreInput emits chooseAnswer with the complete joined string
        if (needsEmit || vm.$parent?.$parent?.userAnswer == null || vm.$parent?.$parent?.userAnswer === '') {
          vm.keyups(vm.preData[fillEls.length - 1] || vm.preData[0], fillEls.length - 1);
        }
      } else if (typeof vm.keyup === 'function') {
        const want = String(fillList[0] ?? '');
        if (vm.preDatass !== want) vm.preDatass = want;
        vm.keyup();
      }
    } catch {
      // ignore Vue introspection errors; DOM events already fired
    }
  }

  function getCurrentMasteryQuestionMeta(root) {
    let questionId = null;
    let nodeName = '';
    try {
      let cur = root;
      while (cur && !cur.__vue__) cur = cur.parentElement;
      let vm = cur?.__vue__;
      for (let d = 0; d < 5 && vm; d++) {
        if (!questionId) {
          const qid = vm.currentQues?.questionId || vm.reviewTopicData?.id;
          if (qid) questionId = Number(qid);
        }
        if (!nodeName && typeof vm.examName === 'string' && vm.examName.trim()) {
          nodeName = vm.examName.trim().replace(/^["']|["']$/g, '');
        }
        vm = vm.$parent;
      }
    } catch {
      // ignore Vue introspection errors
    }
    return { questionId, nodeName };
  }

  async function answerMasteryQuestion(allowFallback) {
    const dom = detectMasteryQuestionDom();
    if (!dom || !dom.titleText) return { ok: false, fallback: false, reason: '未检测到当前题目', title: '' };

    const meta = getCurrentMasteryQuestionMeta(dom.root);
    const optionTexts = dom.type === 'multiple'
      ? dom.checkboxEls.map(getMasteryOptionText)
      : (dom.type === 'single' ? dom.radioEls.map(getMasteryOptionText) : []);
    const match = findMasteryAnswer(dom.titleText, {
      type: dom.type,
      optionTexts,
      blankCount: dom.type === 'completion' ? dom.fillEls.length : 0,
      questionId: meta.questionId,
      nodeName: meta.nodeName
    });
    const answers = match ? (match.item.answers || []) : [];

    if (dom.type === 'judgement' && dom.radioEls.length) {
      let targetEl = null;
      let fallback = false;
      if (answers.length) {
        const pol = judgePolarity(answers[0]);
        targetEl = dom.radioEls.find((el) => judgePolarity(getMasteryOptionText(el)) === pol);
      }
      if (!targetEl && allowFallback) { targetEl = dom.radioEls[0]; fallback = true; }
      if (!targetEl) return { ok: false, fallback: false, reason: '题库未命中', title: dom.titleText };
      // Always click targetEl on studentexamcomh5 (PreRadio click is idempotent and ensures chooseAnswer emits)
      targetEl.click();
      await sleep(240);
      return { ok: true, fallback, answerText: fallback ? '[兜底占位]' : answers.join(' / '), title: dom.titleText, blanks: 1 };
    }

    if (dom.type === 'single' && dom.radioEls.length) {
      let targetEl = null;
      let fallback = false;
      if (answers.length) {
        const indices = matchChoiceOptionIndices(answers, dom.radioEls.map(getMasteryOptionText));
        if (indices.length) targetEl = dom.radioEls[indices[0]];
      }
      if (!targetEl && allowFallback) { targetEl = dom.radioEls[0]; fallback = true; }
      if (!targetEl) return { ok: false, fallback: false, reason: '题库未命中', title: dom.titleText };
      targetEl.click();
      await sleep(240);
      return { ok: true, fallback, answerText: fallback ? '[兜底占位]' : answers[0], title: dom.titleText, blanks: 1 };
    }

    if (dom.type === 'multiple' && dom.checkboxEls.length) {
      let indices = [];
      let fallback = false;
      if (answers.length) indices = matchChoiceOptionIndices(answers, dom.checkboxEls.map(getMasteryOptionText));
      if (!indices.length && allowFallback) { indices = [0]; fallback = true; }
      if (!indices.length) return { ok: false, fallback: false, reason: '题库未命中多选', title: dom.titleText };
      const targetSet = new Set(indices);
      for (let i = 0; i < dom.checkboxEls.length; i++) {
        const cb = dom.checkboxEls[i];
        const checked = cb.classList.contains('is-checked') || Boolean(cb.querySelector('.el-checkbox__input.is-checked'));
        if ((targetSet.has(i) && !checked) || (!targetSet.has(i) && checked)) {
          (cb.querySelector('.el-checkbox__input') || cb).click();
          // Element UI Vue2 checkbox-group requires >= 220ms between clicks so v-model does not overwrite
          await sleep(240 + Math.round(Math.random() * 120));
        }
      }
      return { ok: true, fallback, answerText: fallback ? '[兜底占位]' : answers.join('；'), title: dom.titleText, blanks: indices.length };
    }

    if (dom.type === 'completion' && dom.fillEls.length) {
      let fillList = [];
      let fallback = false;
      if (answers.length) {
        if (dom.fillEls.length === 1 && answers.length > 1) {
          fillList = [answers.join(' ')];
        } else if (answers.length === dom.fillEls.length) {
          fillList = answers.slice();
        } else if (allowFallback) {
          fillList = dom.fillEls.map((_, idx) => String(answers[idx] ?? '1').trim() || '1');
          fallback = true;
        }
      }
      if (fillList.length !== dom.fillEls.length) {
        if (!allowFallback) return { ok: false, fallback: false, reason: '题库未命中填空', title: dom.titleText };
        fillList = dom.fillEls.map(() => '1');
        fallback = true;
      }
      // Critical: studentexamcomh5 PreInput only emits chooseAnswer inside @keyup.native="keyups(item, index)" / "keyup()"
      for (let i = 0; i < dom.fillEls.length; i++) {
        setInputValue(dom.fillEls[i], String(fillList[i] ?? ''), { triggerKeyup: true, blurAfter: false });
        await sleep(140);
      }
      await sleep(80);
      const lastEl = dom.fillEls[dom.fillEls.length - 1];
      if (lastEl) {
        try {
          lastEl.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, cancelable: true, key: 'a', keyCode: 65, which: 65 }));
        } catch {
          lastEl.dispatchEvent(new Event('keyup', { bubbles: true }));
        }
        try { lastEl.dispatchEvent(new FocusEvent('blur', { bubbles: true })); } catch {}
        try { lastEl.blur(); } catch {}
      }
      syncMasteryPreInputVue(dom.fillEls, fillList);
      await sleep(120);
      const allNonEmpty = dom.fillEls.every((el) => (el.value || '').trim().length > 0);
      if (!allNonEmpty) {
        return { ok: false, fallback, reason: '填空写入校验失败', title: dom.titleText, blanks: dom.fillEls.length };
      }
      return { ok: true, fallback, answerText: fallback ? '[兜底占位]' : fillList.join(' | '), title: dom.titleText, blanks: dom.fillEls.length };
    }

    // Ultimate fallback in auto-submit mode for any unexpected widget shape
    if (allowFallback) {
      if (dom.radioEls.length) {
        dom.radioEls[0].click();
        await sleep(240);
        return { ok: true, fallback: true, answerText: '[兜底占位]', title: dom.titleText, blanks: 1 };
      }
      if (dom.checkboxEls.length) {
        (dom.checkboxEls[0].querySelector('.el-checkbox__input') || dom.checkboxEls[0]).click();
        await sleep(260);
        return { ok: true, fallback: true, answerText: '[兜底占位]', title: dom.titleText, blanks: 1 };
      }
      if (dom.fillEls.length) {
        const fbList = dom.fillEls.map(() => '1');
        for (let i = 0; i < dom.fillEls.length; i++) {
          setInputValue(dom.fillEls[i], '1', { triggerKeyup: true, blurAfter: i === dom.fillEls.length - 1 });
          await sleep(140);
        }
        syncMasteryPreInputVue(dom.fillEls, fbList);
        return { ok: true, fallback: true, answerText: '[兜底占位]', title: dom.titleText, blanks: dom.fillEls.length };
      }
    }

    return { ok: false, fallback: false, reason: `未识别题型：${dom.typeText}`, title: dom.titleText };
  }

  async function waitForMasteryQuestionChange(prevSig, timeoutMs = 4500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const dom = detectMasteryQuestionDom();
      const sig = dom ? `${dom.sortNum}|${dom.titleText}` : '';
      if (dom && dom.titleText && sig !== prevSig) {
        await sleep(220);
        return true;
      }
      await sleep(140);
    }
    return false;
  }

  function hasMasteryUnansweredToast() {
    const msgs = Array.from(document.querySelectorAll('.el-message, .el-message--warning, .el-message__content'));
    return msgs.some((el) => {
      try {
        if (getComputedStyle(el).display === 'none') return false;
      } catch {}
      const t = (el.textContent || '').trim();
      return /没有完成|未完成|未做完|还未做完/.test(t);
    });
  }

  async function submitMasteryQuiz(logFn) {
    const btn = document.querySelector('.reviewDone');
    if (!btn) return { ok: false, reason: '未找到提交按钮' };
    logFn('正在提交知识点小测验…', true);
    const startHref = location.href;
    btn.click();

    let clickedConfirm = false;
    const start = Date.now();
    while (Date.now() - start < 7500) {
      if (location.href !== startHref || !location.pathname.startsWith('/studentReviewTestOrExam/')) {
        return { ok: true, navigated: true };
      }
      if (!clickedConfirm && hasMasteryUnansweredToast()) {
        return { ok: false, reason: 'unanswered' };
      }
      if (!clickedConfirm) {
        const visDialogs = Array.from(document.querySelectorAll('.el-dialog__wrapper, .el-message-box__wrapper'))
          .filter((el) => getComputedStyle(el).display !== 'none');
        for (const dlg of visDialogs) {
          const confirmBtn = Array.from(dlg.querySelectorAll('button, span, div')).find((b) => {
            if (b.children.length > 0) return false;
            const t = (b.innerText || '').trim();
            return t === '提交' || t === '确定' || t === '提交试卷';
          });
          if (confirmBtn) {
            await sleep(350);
            confirmBtn.click();
            clickedConfirm = true;
            break;
          }
        }
      }
      await sleep(250);
    }

    if (location.href !== startHref || !location.pathname.startsWith('/studentReviewTestOrExam/')) {
      return { ok: true, navigated: true };
    }
    const stillUnanswered = getMasterySheetItems().some((it) => !it.answered);
    return { ok: false, reason: stillUnanswered ? 'unanswered' : 'no-navigation' };
  }

  async function initMasteryQuizPage() {
    const ready = await waitForSelector('.questionContent', 15000);
    if (!ready) return;
    // Wait for Vue2 quiz sheet to hydrate so slow networks never race with "暂无试题"
    await waitForSelector('.font-sec-style-node, .radio-view li, .checkbox-views label, .fillAnswer input, .input-view textarea', 15000);

    const pipe = getRunningPipeline('mastery');
    const ui = mountHud(
      pipe ? getStageBadgeText(pipe) : '同步中…',
      `
        <div class="ef-status" id="ef-mq-status">正在加载全课静态题库…</div>
        <div class="ef-meta">
          <span id="ef-mq-progress">进度 0 / 0</span>
          <span id="ef-mq-hit">命中 0</span>
        </div>
        <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-mq-bar"></div></div>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-mq-start" type="button" disabled>${pipe ? '暂停托管' : '开始自动答题'}</button>
          <button class="ef-btn-secondary" id="ef-mq-one" type="button" disabled>答当前题</button>
        </div>
        <div class="ef-log" id="ef-mq-log"></div>
        <div class="ef-foot">
          <a class="ef-link" id="ef-mq-refresh">刷新题库</a>
          <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">EngForge v${VERSION} ↗</a>
        </div>
      `
    );

    const statusEl = ui.q('#ef-mq-status');
    const progEl = ui.q('#ef-mq-progress');
    const hitEl = ui.q('#ef-mq-hit');
    const barEl = ui.q('#ef-mq-bar');
    const startBtn = ui.q('#ef-mq-start');
    const oneBtn = ui.q('#ef-mq-one');
    const logBox = ui.q('#ef-mq-log');
    const refreshLink = ui.q('#ef-mq-refresh');

    let running = false;
    let stopRequested = false;

    const syncBanks = async (force = false) => {
      ui.badge.textContent = '同步中…';
      try {
        const res = await loadAllBanks(force);
        const curPipe = getRunningPipeline('mastery');
        ui.badge.textContent = curPipe ? getStageBadgeText(curPipe) : `${res.totalUnique} 题就绪`;
        return res;
      } catch (err) {
        ui.badge.textContent = '加载失败';
        statusEl.textContent = `题库加载失败：${err.message || err}`;
        return null;
      }
    };

    const switchToMasterySortNum = async (sortNum) => {
      const items = getMasterySheetItems();
      const target = items.find((it) => it.sortNum === sortNum);
      if (!target) return false;
      const curDom = detectMasteryQuestionDom();
      if (curDom && curDom.sortNum === sortNum) return true;
      const prevSig = curDom ? `${curDom.sortNum}|${curDom.titleText}` : '';
      target.btn.click();
      await waitForMasteryQuestionChange(prevSig);
      return true;
    };

    const repairUnansweredQuestions = async (allowFallback, includeCurrent = false) => {
      const curSort = detectMasteryQuestionDom()?.sortNum;
      const missing = getMasterySheetItems().filter((it) => !it.answered && (includeCurrent || it.sortNum !== curSort));
      if (!missing.length) return 0;

      let repaired = 0;
      for (const item of missing) {
        if (stopRequested) break;
        await switchToMasterySortNum(item.sortNum);
        if (stopRequested) break;
        const res = await answerMasteryQuestion(allowFallback);
        if (res.ok) {
          repaired++;
          appendHudLog(logBox, `↻ 补填第 ${item.sortNum} 题：${String(res.answerText || '').slice(0, 34)}`, true);
        } else {
          appendHudLog(logBox, `⚠ 第 ${item.sortNum} 题仍未命中：${res.reason}`, false);
        }
        await sleep(360);
      }

      // Navigate to another question once so Zhihuishu triggers saveAnswer() for the last repaired item
      const allItems = getMasterySheetItems();
      if (!stopRequested && allItems.length > 1) {
        const curNow = detectMasteryQuestionDom()?.sortNum;
        const other = allItems.find((it) => it.sortNum !== curNow);
        if (other) {
          await switchToMasterySortNum(other.sortNum);
          await sleep(450);
        }
      }
      return repaired;
    };

    const runMasteryQuiz = async (autoSubmit) => {
      running = true;
      stopRequested = false;
      startBtn.textContent = autoSubmit ? '暂停托管' : '暂停';
      startBtn.classList.add('ef-danger');
      startBtn.disabled = false;
      oneBtn.disabled = true;
      logBox.innerHTML = '';

      const curPipe = getRunningPipeline('mastery');
      const minMs = (curPipe?.config?.masteryMinSec || 1.0) * 1000;
      const maxMs = (curPipe?.config?.masteryMaxSec || 2.4) * 1000;

      const sheetItems = getMasterySheetItems();
      const total = sheetItems.length;
      let done = 0;
      let hits = 0;
      let fallbacks = 0;

      const update = () => {
        const denom = total || done || 1;
        progEl.textContent = `进度 ${done} / ${total || '?'}`;
        hitEl.textContent = fallbacks > 0 ? `命中 ${hits} · 兜底 ${fallbacks}` : `命中 ${hits}`;
        barEl.style.width = `${Math.min(100, Math.round((done / denom) * 100))}%`;
      };

      try {
        for (let i = 0; i < (total || 1); i++) {
          if (stopRequested) break;
          const itemsNow = getMasterySheetItems();
          if (itemsNow[i]) {
            await switchToMasterySortNum(itemsNow[i].sortNum);
          }
          if (stopRequested) break;

          const curDom = detectMasteryQuestionDom();
          const res = await answerMasteryQuestion(autoSubmit);
          done++;
          if (res.ok) {
            if (res.fallback) {
              fallbacks++;
              appendHudLog(logBox, `• 第 ${i + 1} 题：尾题兜底占位`, true);
            } else {
              hits++;
              appendHudLog(logBox, `✓ 第 ${i + 1} 题：${String(res.answerText || '').slice(0, 38)}`, true);
            }
          } else {
            appendHudLog(logBox, `✕ 第 ${i + 1} 题：${res.reason}`, false);
          }
          update();
          statusEl.textContent = `正在作答小测验：第 ${done} / ${total} 题…`;

          if (i < total - 1 && !stopRequested) {
            await sleep(randomHumanDelay(minMs, maxMs, (curDom?.titleText || '').length, res.blanks || 1));
          }
        }

        if (stopRequested) {
          statusEl.textContent = '已暂停并保存断点。';
          return;
        }

        await sleep(550);
        // Check if any earlier question failed to save (still marked no-answer on the sheet) and auto-repair it
        await repairUnansweredQuestions(autoSubmit, false);
        if (stopRequested) {
          statusEl.textContent = '已暂停并保存断点。';
          return;
        }

        if (autoSubmit) {
          let submitted = false;
          for (let attempt = 1; attempt <= 3; attempt++) {
            if (stopRequested) break;
            statusEl.textContent = attempt === 1
              ? `已完成 ${done} 题（命中 ${hits}），正在提交…`
              : `正在进行第 ${attempt} 次补全提交…`;
            const subRes = await submitMasteryQuiz((m, ok) => appendHudLog(logBox, m, ok));
            if (subRes.ok) {
              submitted = true;
              break;
            }
            if (attempt < 3) {
              appendHudLog(logBox, `⚠ 平台提示仍有未完成题目，自动定位补填（第 ${attempt} 轮）…`, false);
              await repairUnansweredQuestions(true, true);
              await sleep(500);
            }
          }

          if (!submitted && !stopRequested) {
            const latestPipe = getRunningPipeline('mastery');
            const ms = latestPipe?.mastery || {};
            const failedTitle = ms.currentNode?.title || '当前知识点';
            appendHudLog(logBox, `⚠ 「${failedTitle}」未能自动交卷，已跳过并继续下一项`, false);
            statusEl.textContent = '本卷存在无法自动提交的题目，3 秒后跳过并继续下一项…';
            if (latestPipe) {
              if (latestPipe.scope === 'single-mastery') {
                pausePipeline('error', `「${failedTitle}」存在未完成题目无法自动交卷，请手动检查后提交。`);
              } else {
                const nextSkipped = Array.from(new Set([...(ms.skippedNodes || []), failedTitle]));
                savePipeline({
                  ...latestPipe,
                  mastery: { ...ms, skippedNodes: nextSkipped, currentNode: null, tempAnswers: {} }
                });
                await sleep(2500);
                if (!stopRequested && ms.returnUrl) location.href = ms.returnUrl;
              }
            }
          }
        } else {
          // In manual mode, if total > 1 and current last question hasn't been committed to sheet yet, save it cleanly
          const curSortNow = detectMasteryQuestionDom()?.sortNum;
          const curSheetItem = getMasterySheetItems().find((it) => it.sortNum === curSortNow);
          if (total > 1 && curSheetItem && !curSheetItem.answered) {
            const prevItem = getMasterySheetItems().find((it) => it.sortNum !== curSortNow);
            if (prevItem) {
              await switchToMasterySortNum(prevItem.sortNum);
              await sleep(300);
              await switchToMasterySortNum(curSortNow);
            }
          }
          const remaining = getMasterySheetItems().filter((it) => !it.answered);
          if (remaining.length > 0) {
            const nums = remaining.map((it) => `第 ${it.sortNum} 题`).join('、');
            statusEl.textContent = `已完成 ${done} 题，仍有 ${remaining.length} 题未保存（${nums}），请补填后点击右上「提交作业」。`;
          } else {
            statusEl.textContent = `全部完成：共 ${done} 题，命中 ${hits} 题（已全部保存）。核对后可点击右上「提交作业」。`;
          }
        }
      } finally {
        running = false;
        stopRequested = false;
        startBtn.classList.remove('ef-danger');
        startBtn.textContent = '重新自动答题';
        startBtn.disabled = false;
        oneBtn.disabled = false;
      }
    };

    refreshLink.addEventListener('click', (e) => {
      e.preventDefault();
      if (!running) syncBanks(true);
    });

    oneBtn.addEventListener('click', async () => {
      if (running) return;
      oneBtn.disabled = true;
      const res = await answerMasteryQuestion(false);
      if (res.ok) {
        statusEl.textContent = `当前题已作答：${String(res.answerText || '').slice(0, 40)}`;
        appendHudLog(logBox, `✓ ${String(res.answerText || '').slice(0, 40)}`, true);
      } else {
        statusEl.textContent = `未命中：${res.reason}`;
        appendHudLog(logBox, `✕ ${res.reason}`, false);
      }
      oneBtn.disabled = false;
    });

    startBtn.addEventListener('click', async () => {
      if (running || getRunningPipeline('mastery')) {
        stopRequested = true;
        pausePipeline('user', '已在知识点小测验作答页暂停，进度已保存。');
        startBtn.disabled = true;
        statusEl.textContent = '已暂停并保存断点…';
        return;
      }
      await runMasteryQuiz(false);
    });

    const loaded = await syncBanks(false);
    if (!loaded) return;

    if (pipe) {
      statusEl.textContent = `全课静态题库就绪（${loaded.totalUnique} 题），即将自动作答…`;
      await sleep(700);
      if (getRunningPipeline('mastery')) await runMasteryQuiz(true);
    } else {
      statusEl.textContent = `全课静态题库已就绪（共 ${loaded.totalUnique} 题），点击下方开始自动作答。`;
      startBtn.disabled = false;
      oneBtn.disabled = false;
    }
  }

  // ---------- 3E. /point/* Mastery Result Page ----------

  async function initPointResultPage(token) {
    const pipe = getRunningPipeline('mastery');
    if (!pipe) {
      unmountHud();
      return;
    }

    let cancelled = false;
    const ui = mountHud(
      getStageBadgeText(pipe),
      `
        <div class="ef-status" id="ef-pt-status">正在读取本次测验结果…</div>
        <div class="ef-actions">
          <button class="ef-btn-primary ef-danger" id="ef-pt-stop" type="button">暂停托管</button>
        </div>
      `
    );
    const statusEl = ui.q('#ef-pt-status');
    ui.q('#ef-pt-stop').addEventListener('click', () => {
      cancelled = true;
      pausePipeline('user', '已在测验报告页暂停，进度已保存。');
      statusEl.textContent = '已暂停并保存断点。';
    });

    // Poll up to 8s for /point/* Vue hydration (initial render shows 0% / 总题数 0 before API returns)
    let bestMastery = 0;
    let totalQ = 0;
    let rightQ = 0;
    const hydrateStart = Date.now();
    while (Date.now() - hydrateStart < 8000) {
      if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
      const text = document.body.innerText || '';
      const bestMatch = text.match(/最好成绩\s*(\d+)%/) || text.match(/(\d+)%\s*掌握度/);
      const totalMatch = text.match(/总题数\s*(\d+)/);
      const rightMatch = text.match(/已答对\s*(\d+)/);
      bestMastery = bestMatch ? parseInt(bestMatch[1], 10) : 0;
      totalQ = totalMatch ? parseInt(totalMatch[1], 10) : 0;
      rightQ = rightMatch ? parseInt(rightMatch[1], 10) : 0;
      if (totalQ > 0) break;
      await sleep(350);
    }
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
    await sleep(450);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
    const isPerfect = totalQ > 0 && rightQ === totalQ;

    const ms = pipe.mastery || {};
    savePipeline({
      ...pipe,
      mastery: {
        ...ms,
        currentNode: { ...(ms.currentNode || {}), lastMastery: bestMastery, lastAttemptPerfect: isPerfect, phase: 'checked' }
      }
    });

    if (!isPerfect && bestMastery < MASTERY_DONE_THRESHOLD && (ms.currentNode?.attempts || 1) < (pipe.config.maxAttempts || 2)) {
      statusEl.textContent = `本次答对 ${rightQ}/${totalQ}（最高 ${bestMastery}%），正在查看解析补齐尾题…`;
      await sleep(700);
      if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;
      const reviewLink = Array.from(document.querySelectorAll('*')).find(
        (el) => el.children.length === 0 && (el.textContent || '').trim() === '查看作答记录与解析'
      );
      if (reviewLink) reviewLink.click();
      else {
        const p = location.pathname.split('/').filter(Boolean);
        if (p.length >= 6) location.href = `${location.origin}/examPreview/${p[1]}/${p[2]}/${p[3]}/${p[4]}/${p[5]}${location.search}`;
      }
      return;
    }

    statusEl.textContent = `✓ 本次答对 ${rightQ}/${totalQ}，最高掌握度 ${bestMastery}%！即将继续…`;
    await sleep(900);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;

    if (ms.masteryHistoryUrl) location.href = ms.masteryHistoryUrl;
    else if (ms.returnUrl) location.href = ms.returnUrl;
  }

  // ---------- 3F. /examPreview/* Ephemeral Tail-Question Fallback ----------

  function parseExamPreviewDom() {
    const items = Array.from(document.querySelectorAll('ul.question-item'));
    const map = {};
    for (const ul of items) {
      const qTypeText = (ul.querySelector('.quest-type')?.innerText || '').trim();
      const title = extractElementText(ul.querySelector('.option-name'));
      if (!title) continue;
      const norm = normalizeText(title);
      if (!norm) continue;

      let type = '';
      if (qTypeText.includes('单选')) type = 'single';
      else if (qTypeText.includes('多选')) type = 'multiple';
      else if (qTypeText.includes('判断')) type = 'judgement';
      else if (qTypeText.includes('填空')) type = 'completion';

      const ansRaw = (ul.querySelector('.answer-title')?.innerText || '').replace(/^参考答案[：:]\s*/, '').trim();
      if (type === 'judgement') {
        const pol = judgePolarity(ansRaw);
        if (pol) map[norm] = { title, type, answers: [pol === 'true' ? '对' : '错'] };
      } else if (type === 'single' || type === 'multiple') {
        const optMap = new Map();
        Array.from(ul.querySelectorAll('label.el-radio, label.el-checkbox')).forEach((lb, idx) => {
          const letterEl = lb.querySelector('.el-radio__label > span:first-child, .el-checkbox__label > span:first-child');
          const letter = ((letterEl?.innerText || '').trim().replace(/[.、:：]/g, '') || String.fromCharCode(65 + idx)).toUpperCase();
          const text = extractElementText(lb.querySelector('.preStyle')) || removeOptionPrefix(extractElementText(lb));
          if (text) optMap.set(letter, text);
        });
        const letters = ansRaw.toUpperCase().split(/[、,，\s|；;]+/).map((s) => s.replace(/[^A-Z]/g, '')).filter(Boolean);
        const resolved = letters.map((L) => optMap.get(L)).filter(Boolean);
        if (resolved.length) map[norm] = { title, type, answers: resolved };
      } else if (type === 'completion' && ansRaw) {
        const blanks = ansRaw.split(/[；;\n]+/).map((s) => s.trim()).filter(Boolean);
        if (blanks.length) map[norm] = { title, type, answers: blanks };
      }
    }
    return map;
  }

  async function initExamPreviewPage(token) {
    const pipe = getRunningPipeline('mastery');
    if (!pipe) {
      unmountHud();
      return;
    }

    await waitForSelector('ul.question-item', 12000);
    if (token !== currentRouteToken) return;
    await sleep(600);
    if (token !== currentRouteToken) return;

    const parsed = parseExamPreviewDom();
    const ms = pipe.mastery || {};
    savePipeline({
      ...pipe,
      mastery: { ...ms, tempAnswers: { ...(ms.tempAnswers || {}), ...parsed } }
    });

    const ui = mountHud(
      '尾题补齐',
      `<div class="ef-status">已临时读取本卷 ${Object.keys(parsed).length} 道解析答案，正在返回冲刺全对…</div>`
    );
    await sleep(900);
    if (token !== currentRouteToken || !getRunningPipeline('mastery')) return;
    if (ms.masteryHistoryUrl) location.href = ms.masteryHistoryUrl;
    else if (ms.returnUrl) location.href = ms.returnUrl;
    void ui;
  }

  // =========================================================================
  // ROUTER DISPATCHER (Cross-Origin & Vue SPA Resilient)
  // =========================================================================

  let currentRouteToken = 0;
  let lastDispatchedKey = '';

  function dispatchRoute() {
    const key = `${location.origin}${location.pathname}`;
    if (key === lastDispatchedKey) return;
    lastDispatchedKey = key;
    const token = ++currentRouteToken;
    const host = location.hostname;
    const path = location.pathname;

    if (host === 'examloop.zhihuishu.com' && path.startsWith('/exam/')) {
      initExamloopPage();
      return;
    }
    if (host === 'studentexamcomh5.zhihuishu.com' && path.startsWith('/studentReviewTestOrExam/')) {
      initMasteryQuizPage();
      return;
    }
    if (host === 'ai-smart-course-student-pro.zhihuishu.com') {
      if (path.startsWith('/singleCourse/taskAndExam/')) initTaskAndExamPage(token);
      else if (path.startsWith('/testDetail/')) initTestDetailPage(token);
      else if (path.startsWith('/singleCourse/knowledgeStudy/')) initKnowledgeStudyPage(token);
      else if (path.startsWith('/learnPage/')) initLearnPage(token);
      else if (path.startsWith('/masteryHistory/')) initMasteryHistoryPage(token);
      else if (path.startsWith('/point/')) initPointResultPage(token);
      else if (path.startsWith('/examPreview/')) initExamPreviewPage(token);
      else unmountHud();
    }
  }

  function installSpaWatcher() {
    if (location.hostname !== 'ai-smart-course-student-pro.zhihuishu.com') return;
    try {
      const origPush = pageWin.history.pushState;
      const origReplace = pageWin.history.replaceState;
      pageWin.history.pushState = function (...args) {
        const ret = origPush.apply(this, args);
        setTimeout(dispatchRoute, 120);
        return ret;
      };
      pageWin.history.replaceState = function (...args) {
        const ret = origReplace.apply(this, args);
        setTimeout(dispatchRoute, 120);
        return ret;
      };
    } catch {
      // ignore
    }
    window.addEventListener('popstate', () => setTimeout(dispatchRoute, 120));
    setInterval(dispatchRoute, 700);
  }

  installSpaWatcher();
  dispatchRoute();
})();
