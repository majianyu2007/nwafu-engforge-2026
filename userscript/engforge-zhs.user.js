// ==UserScript==
// @name         EngForge 2026 工程训练智慧树全自动助手
// @namespace    https://mjy.js.org/nwafu-engforge-2026/
// @version      2.0.0
// @description  面向西北农林科技大学 2026 年 11 月开展的工程训练智慧树课程：内置全课静态题库（1,071 题覆盖 11 项作业与 91 个知识点），支持一键全自动托管（自动刷必学课 → 刷满掌握度小测验 → 章节测验满分连刷）与跨刷新/重启断点续做。
// @author       EngForge (majianyu2007)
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

  const VERSION = '2.0.0';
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
    masteryBankCache: 'engforge_2026_mastery_bank_cache_v2',
    prefs: 'engforge_2026_prefs_v2',
    pipeline: 'engforge_2026_pipeline_v2'
  };

  const STAGE_LABELS = {
    study: '自动刷课',
    mastery: '掌握度测验',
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
    const label = STAGE_LABELS[stage] || '全自动托管';
    return p.stages.length > 1 ? `阶段 ${p.stageIndex + 1}/${p.stages.length} · ${label}` : label;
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
    const label = STAGE_LABELS[stage] || '全自动托管';
    const parts = [];
    if (p.study?.completedNodes?.length) parts.push(`已刷课 ${p.study.completedNodes.length} 节`);
    if (p.mastery?.completedNodes?.length) parts.push(`已满掌握度 ${p.mastery.completedNodes.length} 节`);
    if (p.homework?.completedTasks?.length) parts.push(`已完成测验 ${p.homework.completedTasks.length} 项`);
    const progressStr = parts.length ? parts.join(' · ') : '已记录断点，可一键续跑';
    return `${p.stages.length > 1 ? `阶段 ${p.stageIndex + 1}/${p.stages.length} ` : ''}${label}（${progressStr}）`;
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
        return '检测到图形/滑块验证码，已自动暂停并保存断点。请手动完成验证后点击「继续断点托管」。';
      }
    }
    // Detect visible Element UI auth/habit alert dialogs
    const boxes = Array.from(document.querySelectorAll('.el-message-box__wrapper, .el-dialog__wrapper')).filter(
      (el) => el.offsetParent !== null && getComputedStyle(el).display !== 'none'
    );
    for (const box of boxes) {
      const txt = (box.innerText || '').trim();
      if (/身份认证失败|验证码|拖动滑块|安全验证|学习习惯|登录已过期|重新登录/.test(txt)) {
        return '检测到平台安全校验或身份确认弹窗，已自动暂停并保存断点。处理完成后点击「继续断点托管」即可续跑。';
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

  function setInputValue(input, value) {
    const setter = input.tagName === 'TEXTAREA' ? nativeTextareaSetter : nativeInputSetter;
    if (setter) setter.call(input, value);
    else input.value = value;
    try {
      Reflect.set(input, 'composition', true);
    } catch {
      // ignore
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function matchChoiceOptionIndices(answers, optionTexts) {
    const normOpts = optionTexts.map((t) => normalizeText(removeOptionPrefix(t)));
    const normAns = answers.map((a) => normalizeText(removeOptionPrefix(a))).filter(Boolean);
    const matched = new Set();

    for (const ans of normAns) {
      const idx = normOpts.findIndex((o) => o && o === ans);
      if (idx !== -1) {
        matched.add(idx);
        continue;
      }
      let bestIdx = -1;
      let bestScore = 0;
      for (let i = 0; i < normOpts.length; i++) {
        if (!normOpts[i]) continue;
        const sc = diceSimilarity(ans, normOpts[i]);
        if (sc > bestScore) {
          bestScore = sc;
          bestIdx = i;
        }
      }
      if (bestIdx !== -1 && bestScore > 0.6) matched.add(bestIdx);
    }
    return Array.from(matched);
  }

  // ---------- Static Question Banks Loader (Homework 297 + Mastery 967 = 1,071 Unique) ----------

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

  function searchInIndexedList(list, rawTitle, minFuzzy = 0.65) {
    const q = normalizeText(rawTitle);
    if (!q || !list.length) return null;

    for (const item of list) {
      if (item._norm === q) return { item, score: 1.0, strategy: 'exact' };
    }
    const qNoNum = stripLeadingNumber(q);
    if (qNoNum.length >= 6) {
      for (const item of list) {
        if (item._normNoNum === qNoNum) return { item, score: 0.99, strategy: 'no-prefix' };
      }
    }

    let best = null;
    let bestScore = 0;
    for (const item of list) {
      const k = item._norm;
      if (q.length >= 8 && (k.includes(q) || q.includes(k))) {
        const ratio = Math.min(q.length, k.length) / Math.max(q.length, k.length);
        if (ratio > bestScore) {
          bestScore = ratio;
          best = item;
        }
        continue;
      }
      const sc = diceSimilarity(q, k);
      if (sc > bestScore) {
        bestScore = sc;
        best = item;
      }
    }
    if (best && bestScore >= minFuzzy) {
      return { item: best, score: bestScore, strategy: 'fuzzy' };
    }
    return null;
  }

  function findHomeworkAnswer(rawTitle) {
    return searchInIndexedList(indexedHwBank, rawTitle, 0.65);
  }

  function findMasteryAnswer(rawTitle) {
    const p = getPipeline();
    if (p?.mastery?.tempAnswers) {
      const q = normalizeText(rawTitle);
      if (p.mastery.tempAnswers[q]) {
        return { item: p.mastery.tempAnswers[q], score: 1.0, strategy: 'session' };
      }
    }
    return (
      searchInIndexedList(indexedMasteryBank, rawTitle, 0.72) ||
      searchInIndexedList(indexedHwBank, rawTitle, 0.72)
    );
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
        width: 344px;
        max-width: calc(100vw - 24px);
        z-index: 999999;
        font-family: "SF Pro Text", "SF Pro SC", "PingFang SC", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
        color: #1d1d1f;
        background: rgba(255, 255, 255, 0.94);
        -webkit-backdrop-filter: saturate(180%) blur(20px);
        backdrop-filter: saturate(180%) blur(20px);
        border: 1px solid rgba(0, 0, 0, 0.08);
        border-radius: 18px;
        overflow: hidden;
        user-select: none;
        box-shadow: 0 12px 36px rgba(0, 0, 0, 0.12);
      }
      #engforge-hud.ef-collapsed { width: auto; border-radius: 9999px; }
      #engforge-hud.ef-collapsed .ef-body { display: none; }
      #engforge-hud * { box-sizing: border-box; }
      #engforge-hud .ef-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
        padding: 11px 15px;
        background: rgba(245, 245, 247, 0.9);
        border-bottom: 1px solid rgba(0, 0, 0, 0.06);
        cursor: move;
      }
      #engforge-hud.ef-collapsed .ef-header { border-bottom: none; padding: 9px 14px; }
      #engforge-hud .ef-title {
        font-size: 14px;
        font-weight: 600;
        letter-spacing: -0.22px;
        color: #1d1d1f;
      }
      #engforge-hud .ef-badge {
        font-size: 12px;
        color: #0066cc;
        margin-left: 6px;
        font-weight: 600;
      }
      #engforge-hud .ef-toggle {
        background: #ffffff;
        border: 1px solid rgba(0, 0, 0, 0.1);
        border-radius: 9999px;
        color: #333333;
        font-size: 12px;
        padding: 3px 10px;
        cursor: pointer;
        transition: transform 0.12s ease;
      }
      #engforge-hud .ef-toggle:active { transform: scale(0.95); }
      #engforge-hud .ef-body { padding: 14px 15px; }
      #engforge-hud .ef-status {
        font-size: 13px;
        line-height: 1.48;
        color: #1d1d1f;
        margin-bottom: 10px;
        word-break: break-word;
      }
      #engforge-hud .ef-resume-card {
        background: #f0f6ff;
        border: 1px solid rgba(0, 113, 227, 0.22);
        border-radius: 12px;
        padding: 10px 12px;
        margin-bottom: 10px;
      }
      #engforge-hud .ef-resume-title {
        font-size: 12px;
        font-weight: 600;
        color: #0066cc;
        margin-bottom: 3px;
      }
      #engforge-hud .ef-resume-desc {
        font-size: 12px;
        line-height: 1.45;
        color: #1d1d1f;
        margin-bottom: 8px;
      }
      #engforge-hud .ef-meta {
        font-size: 12px;
        color: #6e6e73;
        margin-bottom: 8px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        font-variant-numeric: tabular-nums;
      }
      #engforge-hud .ef-progress-track {
        height: 4px;
        background: #ececef;
        border-radius: 9999px;
        overflow: hidden;
        margin-bottom: 11px;
      }
      #engforge-hud .ef-progress-bar {
        height: 100%;
        width: 0%;
        background: #0071e3;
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
        padding: 9px 14px;
        font-size: 13px;
        font-weight: 400;
        cursor: pointer;
        transition: transform 0.12s ease, opacity 0.15s ease, background-color 0.15s ease;
      }
      #engforge-hud .ef-btn-primary:hover:not(:disabled) { background: #0066cc; }
      #engforge-hud .ef-btn-primary.ef-danger { background: #1d1d1f; }
      #engforge-hud .ef-btn-primary:active { transform: scale(0.95); }
      #engforge-hud .ef-btn-primary:disabled { opacity: 0.42; cursor: not-allowed; }
      #engforge-hud .ef-btn-secondary {
        background: #ffffff;
        color: #0066cc;
        border: 1px solid #0066cc;
        border-radius: 9999px;
        padding: 8px 13px;
        font-size: 13px;
        cursor: pointer;
        transition: transform 0.12s ease, opacity 0.15s ease;
        white-space: nowrap;
      }
      #engforge-hud .ef-btn-secondary:active { transform: scale(0.95); }
      #engforge-hud .ef-btn-secondary:disabled { opacity: 0.42; cursor: not-allowed; }
      #engforge-hud .ef-btn-ghost {
        background: #ffffff;
        color: #6e6e73;
        border: 1px solid rgba(0, 0, 0, 0.12);
        border-radius: 9999px;
        padding: 7px 12px;
        font-size: 12px;
        cursor: pointer;
        white-space: nowrap;
      }
      #engforge-hud .ef-panel {
        background: #f5f5f7;
        border-radius: 12px;
        padding: 10px 12px;
        margin-bottom: 10px;
      }
      #engforge-hud .ef-check-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
        color: #1d1d1f;
        padding: 4px 0;
        cursor: pointer;
      }
      #engforge-hud .ef-check-left {
        display: flex;
        align-items: center;
        gap: 7px;
      }
      #engforge-hud .ef-check-left input { accent-color: #0071e3; }
      #engforge-hud .ef-check-sub { font-size: 11px; color: #6e6e73; font-variant-numeric: tabular-nums; }
      #engforge-hud .ef-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        font-size: 12px;
        color: #424245;
        margin-bottom: 8px;
      }
      #engforge-hud .ef-row:last-child { margin-bottom: 0; }
      #engforge-hud select,
      #engforge-hud input[type="number"] {
        font-size: 12px;
        color: #1d1d1f;
        background: #ffffff;
        border: 1px solid rgba(0, 0, 0, 0.12);
        border-radius: 8px;
        padding: 3px 8px;
        outline: none;
      }
      #engforge-hud input[type="number"] { width: 54px; text-align: center; }
      #engforge-hud .ef-custom-range { display: flex; align-items: center; gap: 4px; }
      #engforge-hud .ef-consent {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 9px 10px;
        margin-bottom: 10px;
        background: #f5f5f7;
        border-radius: 11px;
        font-size: 12px;
        line-height: 1.45;
        color: #333333;
        cursor: pointer;
      }
      #engforge-hud .ef-consent input {
        margin-top: 2px;
        accent-color: #0071e3;
        flex-shrink: 0;
      }
      #engforge-hud .ef-pill-list {
        display: flex;
        flex-wrap: wrap;
        gap: 5px;
        margin-bottom: 10px;
        max-height: 76px;
        overflow-y: auto;
      }
      #engforge-hud .ef-pill {
        font-size: 11px;
        padding: 2px 8px;
        border-radius: 9999px;
        background: #f5f5f7;
        color: #424245;
      }
      #engforge-hud .ef-log {
        max-height: 136px;
        overflow-y: auto;
        background: #f5f5f7;
        border-radius: 11px;
        padding: 8px 10px;
        font-size: 12px;
        line-height: 1.48;
        color: #333333;
      }
      #engforge-hud .ef-log-item {
        padding: 3px 0;
        border-bottom: 1px solid rgba(0, 0, 0, 0.05);
        word-break: break-word;
      }
      #engforge-hud .ef-log-item:last-child { border-bottom: none; }
      #engforge-hud .ef-log-ok { color: #1d1d1f; }
      #engforge-hud .ef-log-fail { color: #7a7a7a; }
      #engforge-hud .ef-foot {
        margin-top: 10px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        font-size: 12px;
        color: #7a7a7a;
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
          <div>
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
      const origOpen = pageWin.open;
      let done = false;
      const cleanup = () => {
        if (!done) {
          done = true;
          try { pageWin.open = origOpen; } catch {}
        }
      };
      const timer = setTimeout(() => { cleanup(); resolve(null); }, timeoutMs);
      try {
        pageWin.open = function (url) {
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
      } catch {
        // ignore
      }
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

  function applyOfficialVideoSpeed(video, targetRate) {
    const rate = [1.0, 1.25, 1.5].includes(Number(targetRate)) ? Number(targetRate) : 1.5;
    const clsMap = { 1.5: '.speedTab15', 1.25: '.speedTab10', 1.0: '.speedTab05' };
    const btn = document.querySelector(clsMap[rate]) ||
      Array.from(document.querySelectorAll('.speedTab, [rate]')).find((el) => parseFloat(el.getAttribute('rate')) === rate);
    if (btn) btn.click();
    if (video) {
      try {
        video.muted = true;
        video.volume = 0;
        video.playbackRate = rate;
      } catch {
        // ignore
      }
    }
    return rate;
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

    const appliedRate = applyOfficialVideoSpeed(video, speed);
    if (video.ended || (video.duration > 1 && video.currentTime >= video.duration - 0.5)) {
      try { video.currentTime = 0; } catch {}
    }

    try {
      if (video.paused) await video.play();
    } catch {
      const playBtn = document.querySelector('.playButton, #playButton');
      if (playBtn) playBtn.click();
    }

    onLog(`▶ 播放必学视频：${resource.title}（${formatDuration(video.duration)} · ${appliedRate}x 静音）`, true);

    let lastTime = video.currentTime || 0;
    let stuckSec = 0;
    let speedTick = 0;

    while (true) {
      if (isCancelled()) {
        try { video.pause(); } catch {}
        return { ok: false, stopped: true };
      }

      const gate = detectBlockingGate();
      if (gate) {
        try { video.pause(); } catch {}
        onBlocked(gate);
        return { ok: false, blocked: true };
      }

      const curVideo = document.querySelector('#videoContStudy video, .video-player-wrapper video, video') || video;
      const dur = Number.isFinite(curVideo.duration) && curVideo.duration > 0 ? curVideo.duration : 0;
      const cur = Number.isFinite(curVideo.currentTime) ? curVideo.currentTime : 0;

      if (dur > 0) {
        const pct = Math.min(100, Math.round((cur / dur) * 100));
        onProgress(pct);
        onStatus(`正在播放「${resource.title}」${formatDuration(cur)} / ${formatDuration(dur)}（${appliedRate}x 静音）`);
      }

      if (curVideo.ended || (dur > 0 && cur >= dur - 0.35)) {
        onProgress(100);
        onStatus(`✓ 「${resource.title}」播放完成，等待服务端同步进度…`);
        // Critical: Zhihuishu onComplete fires setReport() async without awaiting before list refresh; wait 2.6s for server commit!
        await sleep(2600);
        return { ok: true };
      }

      // Keep muted & maintain official speed & auto-resume if paused
      try {
        curVideo.muted = true;
        curVideo.volume = 0;
        if (speedTick % 4 === 0 && Math.abs((curVideo.playbackRate || 1) - appliedRate) > 0.05) {
          applyOfficialVideoSpeed(curVideo, appliedRate);
        }
        if (curVideo.paused && !curVideo.ended) {
          curVideo.play().catch(() => {});
        }
      } catch {
        // ignore
      }

      if (Math.abs(cur - lastTime) < 0.08) {
        stuckSec++;
      } else {
        stuckSec = 0;
        lastTime = cur;
      }

      if (stuckSec >= 25) {
        onLog(`⚠ 视频「${resource.title}」连续 25 秒无进展，跳过继续`, false);
        return { ok: false, skipped: true };
      }

      speedTick++;
      await sleep(1000);
    }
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

    // Track handled keys within this node session (prevents Zhihuishu async setReport race from re-playing finished videos!)
    const handledKeys = new Set();
    let doneCount = 0;

    for (let guard = 0; guard < required.length + 4; guard++) {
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

    const match = findHomeworkAnswer(dom.titleText);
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

  async function submitExamloopPaper(logFn) {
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
    while (Date.now() - dlgStart < 6000) {
      const buttons = Array.from(document.querySelectorAll('button')).filter((b) => {
        if (!b.offsetParent) return false;
        const t = (b.innerText || '').trim();
        return t === '确定' || t === '确认提交';
      });
      if (buttons.length > 0) {
        confirmBtn = buttons[buttons.length - 1];
        break;
      }
      await sleep(200);
    }

    if (!confirmBtn) return { ok: false, reason: '未检测到交卷确认弹窗' };

    const p = getRunningPipeline('homework');
    if (p) savePipeline({ ...p, homework: { ...p.homework, phase: 'submitting' } });

    await sleep(450);
    logFn('已确认交卷，等待服务端确认…', true);
    confirmBtn.click();

    const subStart = Date.now();
    while (Date.now() - subStart < 18000) {
      if (isExamloopReviewMode()) return { ok: true };
      const bodyTxt = document.body.innerText || '';
      if (bodyTxt.includes('试卷已提交') || bodyTxt.includes('提交成功')) return { ok: true };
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
      pipe ? getStageBadgeText(pipe) : '加载题库中…',
      `
        <div class="ef-status" id="ef-status">正在初始化静态题库…</div>
        <div class="ef-meta">
          <span id="ef-progress-text">进度 0 / 0</span>
          <span id="ef-hit-text">命中 0</span>
        </div>
        <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-progress-bar"></div></div>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-start-btn" type="button" disabled>${pipe ? '暂停并保存断点' : '开始自动答题'}</button>
          <button class="ef-btn-secondary" id="ef-one-btn" type="button" disabled>答当前题</button>
        </div>
        <div class="ef-panel">
          <div class="ef-row">
            <span>作答节奏（随机拟真）</span>
            <select id="ef-delay-select">
              <option value="fast" ${prefs.hwPreset === 'fast' ? 'selected' : ''}>0.6–1.2 秒（快速）</option>
              <option value="human" ${prefs.hwPreset === 'human' ? 'selected' : ''}>1.5–3.5 秒（拟真）</option>
              <option value="safe" ${prefs.hwPreset === 'safe' ? 'selected' : ''}>3.0–6.0 秒（稳妥）</option>
            </select>
          </div>
        </div>
        <div class="ef-log" id="ef-log"><div class="ef-log-item">等待操作…</div></div>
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
      startBtn.textContent = isBatchMode ? '暂停并保存断点' : '暂停答题';
      startBtn.classList.add('ef-danger');
      startBtn.disabled = false;
      oneBtn.disabled = true;
      logBox.innerHTML = '';

      const [minMs, maxMs] = getDelayBounds();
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
            statusEl.textContent = `${isBatchMode ? '【连刷】' : ''}正在作答：第 ${done} / ${total} 题…`;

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
          statusEl.textContent = `【连刷暂停】本卷 ${hits}/${done} 题已全部命中，等待你核对提交；提交返回任务页后可继续。`;
          appendHudLog(logBox, `✓ 本卷 ${hits}/${done} 题 100% 命中（手动交卷模式）`, true);
          return { ok: true, manualSubmit: true };
        }

        statusEl.textContent = `【连刷】${hits}/${done} 题 100% 命中，正在自动提交…`;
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
            startBtn.textContent = '暂停并保存断点';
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
          const taskName = curPipe.homework.currentTask || '当前测验';
          statusEl.textContent = `【全自动连刷】已进入「${taskName}」，即将自动作答…`;
          appendHudLog(logBox, `已载入 ${res.count} 题静态题库，准备连刷「${taskName}」`, true);
          await sleep(900);
          if (getRunningPipeline('homework')) await runWholePaper(true);
        } else {
          statusEl.textContent = `题库已就绪（共 ${res.count} 题），点击下方按钮开始自动答题。`;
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
      await sleep(1000);
    }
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
      unfinished.length > 0 ? `待完成 ${unfinished.length} 项` : '全部已完成',
      `
        <div id="ef-hw-resume-slot"></div>
        <div class="ef-status" id="ef-hw-status"></div>
        <div class="ef-pill-list" id="ef-hw-pills"></div>
        <div class="ef-panel">
          <div class="ef-row">
            <span>答题节奏</span>
            <select id="ef-hw-preset">
              <option value="fast" ${prefs.hwPreset === 'fast' ? 'selected' : ''}>快速（0.6–1.2s）</option>
              <option value="human" ${prefs.hwPreset === 'human' ? 'selected' : ''}>拟真（1.5–3.5s · 推荐）</option>
              <option value="safe" ${prefs.hwPreset === 'safe' ? 'selected' : ''}>稳妥（3.0–6.0s）</option>
              <option value="custom" ${prefs.hwPreset === 'custom' ? 'selected' : ''}>自定义区间</option>
            </select>
          </div>
          <div class="ef-row" id="ef-hw-custom-row" style="${prefs.hwPreset === 'custom' ? '' : 'display:none'}">
            <span>单题间隔（秒）</span>
            <div class="ef-custom-range">
              <input type="number" id="ef-hw-min" min="0.4" max="30" step="0.2" value="${prefs.hwMinSec}" />
              <span>~</span>
              <input type="number" id="ef-hw-max" min="0.6" max="60" step="0.2" value="${prefs.hwMaxSec}" />
            </div>
          </div>
          <div class="ef-row">
            <span>测验间休息</span>
            <select id="ef-hw-rest">
              <option value="3-6" ${prefs.hwRestMinSec === 3 ? 'selected' : ''}>3–6 秒</option>
              <option value="5-10" ${prefs.hwRestMinSec === 5 ? 'selected' : ''}>5–10 秒（推荐）</option>
              <option value="10-18" ${prefs.hwRestMinSec === 10 ? 'selected' : ''}>10–18 秒</option>
            </select>
          </div>
          <div class="ef-row">
            <span>交卷策略</span>
            <select id="ef-hw-submit-mode">
              <option value="auto" ${prefs.hwAutoSubmit ? 'selected' : ''}>满分校验后自动交卷</option>
              <option value="manual" ${!prefs.hwAutoSubmit ? 'selected' : ''}>作答后暂停待我核对</option>
            </select>
          </div>
        </div>
        <label class="ef-consent" id="ef-hw-consent-wrap">
          <input type="checkbox" id="ef-hw-consent" />
          <span>我已知情并同意：在确认本卷 100% 命中题库且全部作答后自动提交，并按设定节奏连续完成剩余测验。</span>
        </label>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-hw-start" type="button"></button>
          <button class="ef-btn-secondary" id="ef-hw-rescan" type="button">刷新列表</button>
        </div>
        <div class="ef-log" id="ef-hw-log"><div class="ef-log-item">等待操作…</div></div>
        <div class="ef-foot">
          ${ksUrl ? `<a class="ef-link" href="${ksUrl}">← 课程学习与一键托管</a>` : '<span>动态识别剩余测验</span>'}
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
      resumeSlot.innerHTML = `
        <div class="ef-resume-card">
          <div class="ef-resume-title">断点续做 · 上次托管尚未完成</div>
          <div class="ef-resume-desc">${escapeHtml(describeCheckpointSummary(p))}${p.pauseMessage ? `<br>${escapeHtml(p.pauseMessage)}` : ''}</div>
          <div class="ef-actions" style="margin-bottom:0">
            <button class="ef-btn-primary" id="ef-hw-resume-btn" type="button">继续断点托管</button>
            <button class="ef-btn-ghost" id="ef-hw-discard-btn" type="button">放弃断点</button>
          </div>
        </div>
      `;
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

      if (active) {
        startBtn.textContent = '暂停并保存断点';
        startBtn.classList.add('ef-danger');
        startBtn.disabled = false;
      } else {
        startBtn.classList.remove('ef-danger');
        startBtn.textContent = unfinished.length ? `开始章节测验连刷（${unfinished.length} 项）` : '暂无剩余测验';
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
      statusEl.textContent = `【${getStageBadgeText(curPipe)}】已完成 ${(hw.completedTasks || []).length} 项，正在进入「${next.title}」…`;
      appendHudLog(logBox, `→ 进入测验：${next.title}`, true);
      refreshUi();

      const opened = await clickAndFollowInSameTab(next.card, 12000);
      if (!opened && token === currentRouteToken && !location.pathname.includes('/testDetail/')) {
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
          (left) => { statusEl.textContent = `【${getStageBadgeText(activePipe)}】剩余 ${unfinished.length} 项，${left} 秒后进入下一项…`; }
        );
        if (okWait) await openNextHomework();
      }
    } else if (!hasPausedCheckpoint) {
      statusEl.textContent = unfinished.length
        ? `检测到 ${unfinished.length} 项待完成章节测验。配置节奏并同意后即可全自动连刷，支持随时暂停与断点续做。`
        : '所有章节测验均已完成！';
    } else {
      statusEl.textContent = '上方检测到未完成的托管断点，可直接继续，或在下方重新配置。';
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
        <div class="ef-status" id="ef-td-status">正在检测测验详情页…</div>
        <div class="ef-actions">
          <button class="ef-btn-primary ef-danger" id="ef-td-stop" type="button">暂停并保存断点</button>
        </div>
      `
    );
    const statusEl = ui.q('#ef-td-status');
    ui.q('#ef-td-stop').addEventListener('click', () => {
      cancelled = true;
      pausePipeline('user', '已在测验详情页暂停，进度已保存。');
      statusEl.textContent = '已暂停并保存断点。';
    });

    const btn = await waitForSelector('.info-btn', 12000);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('homework')) return;

    const btnText = (btn?.innerText || '').trim();
    const hw = pipe.homework || {};
    const isCompleted = !btn || /查看解析|查看报告|查看成绩/.test(btnText) || hw.phase === 'submitting' || hw.phase === 'returning';

    if (isCompleted) {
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

    if (/开始|继续|去答题|进入/.test(btnText)) {
      statusEl.textContent = `即将进入「${hw.currentTask || '当前测验'}」作答页…`;
      await sleep(1000);
      if (cancelled || token !== currentRouteToken || !getRunningPipeline('homework')) return;
      savePipeline({ ...pipe, homework: { ...hw, phase: 'answering' } });
      btn.click();
    } else {
      statusEl.textContent = `未知按钮状态「${btnText}」，已暂停并保存断点。`;
      pausePipeline('error', `测验详情页出现未知按钮「${btnText}」`);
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
      const pendingStudy = nodes.filter((n) => n.studyPct < 100 && !skipStudy.has(n.nodeUid || n.title));
      const doneStudy = nodes.filter((n) => n.studyPct >= 100);
      const testable = nodes.filter((n) => !n.exempt);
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
      '一键全自动托管',
      `
        <div id="ef-ks-resume-slot"></div>
        <div class="ef-status" id="ef-ks-status"></div>
        <div class="ef-meta">
          <span id="ef-ks-counts"></span>
          <span id="ef-ks-sub-meta">断点续做已开启</span>
        </div>
        <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-ks-bar"></div></div>
        <div class="ef-panel" id="ef-ks-stage-panel">
          <label class="ef-check-row">
            <span class="ef-check-left">
              <input type="checkbox" id="ef-st-study" ${prefs.stageStudy ? 'checked' : ''} />
              <span>1. 自动刷必学课（补齐学习进度）</span>
            </span>
            <span class="ef-check-sub" id="ef-st-study-cnt"></span>
          </label>
          <label class="ef-check-row">
            <span class="ef-check-left">
              <input type="checkbox" id="ef-st-mastery" ${prefs.stageMastery ? 'checked' : ''} />
              <span>2. 知识点小测验（拉满掌握度）</span>
            </span>
            <span class="ef-check-sub" id="ef-st-mastery-cnt"></span>
          </label>
          <label class="ef-check-row">
            <span class="ef-check-left">
              <input type="checkbox" id="ef-st-homework" ${prefs.stageHomework ? 'checked' : ''} />
              <span>3. 章节测验（跳转任务页满分连刷）</span>
            </span>
            <span class="ef-check-sub">动态识别</span>
          </label>
        </div>
        <div class="ef-panel" id="ef-ks-cfg-panel">
          <div class="ef-row" id="ef-row-speed">
            <span>视频倍速（静音）</span>
            <select id="ef-ks-speed">
              <option value="1" ${prefs.videoSpeed === 1 ? 'selected' : ''}>1.0x 原速</option>
              <option value="1.25" ${prefs.videoSpeed === 1.25 ? 'selected' : ''}>1.25x 轻快</option>
              <option value="1.5" ${prefs.videoSpeed === 1.5 ? 'selected' : ''}>1.5x 官方推荐</option>
            </select>
          </div>
          <div class="ef-row" id="ef-row-preset">
            <span>答题拟真节奏</span>
            <select id="ef-ks-preset">
              <option value="fast" ${prefs.masteryPreset === 'fast' ? 'selected' : ''}>快速（0.5–1.2s）</option>
              <option value="human" ${prefs.masteryPreset === 'human' ? 'selected' : ''}>拟真（1.0–3.5s · 推荐）</option>
              <option value="safe" ${prefs.masteryPreset === 'safe' ? 'selected' : ''}>稳妥（2.5–6.0s）</option>
            </select>
          </div>
          <div class="ef-row" id="ef-row-hw-submit">
            <span>章节交卷策略</span>
            <select id="ef-ks-hw-submit">
              <option value="auto" ${prefs.hwAutoSubmit ? 'selected' : ''}>满分安全阀后自动交卷</option>
              <option value="manual" ${!prefs.hwAutoSubmit ? 'selected' : ''}>作答后暂停待我核对</option>
            </select>
          </div>
        </div>
        <label class="ef-consent" id="ef-ks-consent-wrap">
          <input type="checkbox" id="ef-ks-consent" />
          <span>我已知情并同意：按已勾选阶段与拟真节奏自动完成必学资源学习、掌握度小测验及章节测验（遇验证码或未命中将自动暂停并保存断点）。</span>
        </label>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-ks-start" type="button"></button>
        </div>
        <div class="ef-log" id="ef-ks-log"><div class="ef-log-item">等待操作…</div></div>
        <div class="ef-foot">
          ${teUrl ? `<a class="ef-link" href="${teUrl}">章节测验列表 →</a>` : '<span>全课 1,071 题静态直连</span>'}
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
      const stages = [];
      if (ckStudy.checked) stages.push('study');
      if (ckMastery.checked) stages.push('mastery');
      if (ckHomework.checked) stages.push('homework');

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
      resumeSlot.innerHTML = `
        <div class="ef-resume-card">
          <div class="ef-resume-title">断点续做 · 检测到未完成的托管进度</div>
          <div class="ef-resume-desc">${escapeHtml(describeCheckpointSummary(p))}${p.pauseMessage ? `<br>${escapeHtml(p.pauseMessage)}` : ''}</div>
          <div class="ef-actions" style="margin-bottom:0">
            <button class="ef-btn-primary" id="ef-ks-resume-btn" type="button">继续断点托管</button>
            <button class="ef-btn-ghost" id="ef-ks-discard-btn" type="button">放弃断点</button>
          </div>
        </div>
      `;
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

      studyCntEl.textContent = snap.pendingStudy.length ? `剩 ${snap.pendingStudy.length} 节` : '已满';
      masteryCntEl.textContent = snap.pendingMastery.length ? `剩 ${snap.pendingMastery.length} 节` : '已满';
      countsEl.textContent = `刷课 ${snap.doneStudy.length}/${snap.totalNodes} · 掌握度 ${snap.doneMastery.length}/${snap.testable.length}`;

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
        startBtn.textContent = '暂停并保存断点';
        startBtn.classList.add('ef-danger');
        startBtn.disabled = false;
      } else {
        ui.badge.textContent = (snap.pendingStudy.length + snap.pendingMastery.length) > 0
          ? `待完成 ${snap.pendingStudy.length + snap.pendingMastery.length} 项`
          : '课程进度已满';
        startBtn.classList.remove('ef-danger');
        startBtn.textContent = selectedCount > 1
          ? `一键全自动托管（${selectedCount} 阶段）`
          : selectedCount === 1
            ? `开始${ckStudy.checked ? '自动刷课' : ckMastery.checked ? '刷满掌握度' : '章节测验连刷'}`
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
          appendHudLog(logBox, `✓ 刷课阶段已全部完成（${snap.doneStudy.length}/${snap.totalNodes} 节 100%）`, true);
          const adv = completeCurrentStageOrFinish(curPipe);
          if (adv.done) {
            statusEl.textContent = `✓ 全自动托管已完成！全部 ${snap.totalNodes} 个知识点必学进度已达 100%。`;
            refreshUi();
            return;
          }
          statusEl.textContent = `✓ 自动刷课已完成，即将进入下一阶段：${STAGE_LABELS[adv.nextStage]}…`;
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

        statusEl.textContent = `【${getStageBadgeText(curPipe)}】剩余 ${pending.length} 节，正在进入「${next.title}」（当前 ${next.studyPct}%）…`;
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
          appendHudLog(logBox, `✓ 掌握度阶段已全部拉满（${snap.doneMastery.length}/${snap.testable.length} 节）`, true);
          const adv = completeCurrentStageOrFinish(curPipe);
          if (adv.done) {
            statusEl.textContent = `✓ 全自动托管已完成！全部可测知识点掌握度已拉满。`;
            refreshUi();
            return;
          }
          statusEl.textContent = `✓ 掌握度已全部拉满，即将进入下一阶段：${STAGE_LABELS[adv.nextStage]}…`;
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
        statusEl.textContent = `【${getStageBadgeText(curPipe)}】剩余 ${pending.length} 节，正在进入「${next.title}」（当前 ${next.mastery}%）…`;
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
        statusEl.textContent = `【${getStageBadgeText(curPipe)}】正在前往章节测验任务页…`;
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
        statusEl.textContent = '正在同步全课静态题库（1,071 题）…';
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
        (left) => { statusEl.textContent = `【${getStageBadgeText(activePipe)}】${left} 秒后继续执行…`; }
      );
      if (okWait) {
        const freshPipe = getRunningPipeline();
        if (freshPipe) await driveCurrentStageFromKnowledgeStudy(freshPipe);
      }
    } else {
      const snap = getCourseSnapshot();
      const paused = getPipeline();
      if (paused && paused.status === 'paused') {
        statusEl.textContent = '上方检测到未完成的托管断点，点击「继续断点托管」即可无缝续跑。';
      } else {
        statusEl.textContent = (snap.pendingStudy.length || snap.pendingMastery.length)
          ? `检测到 ${snap.pendingStudy.length} 节待刷必学课、${snap.pendingMastery.length} 节待满掌握度。勾选阶段即可一键托管。`
          : '所有知识点必学进度与掌握度均已拉满！可勾选「章节测验」继续完成剩余作业。';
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
            <span id="ef-lp-meta">已完成 ${doneNodesCount} 节 · 队列剩 ${remainingQueue.length} 节</span>
            <span>${pipe.config.videoSpeed || 1.5}x 静音</span>
          </div>
          <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-lp-bar"></div></div>
          <div class="ef-actions">
            <button class="ef-btn-primary ef-danger" id="ef-lp-pause" type="button">暂停并保存断点</button>
          </div>
          <div class="ef-log" id="ef-lp-log"><div class="ef-log-item">准备开始自动刷必学课…</div></div>
          <div class="ef-foot">
            <span>仅刷必学资源 · 跳过选学</span>
            <a class="ef-link" href="${HOMEPAGE_URL}" target="_blank" rel="noopener">EngForge v${VERSION} ↗</a>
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
            <button class="ef-btn-primary ef-danger" id="ef-lp-stop" type="button">暂停并保存断点</button>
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
        statusEl.textContent = alreadyDone
          ? `✓ 「${latest.title}」掌握度已达 ${latest.mastery}%，正在继续…`
          : `跳过「${latest.title}」（${latest.isExempt ? '免考' : '暂无可测题目'}）…`;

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

      statusEl.textContent = `【${getStageBadgeText(pipe)}】「${latest.title}」（当前 ${latest.mastery ?? 0}%），正在进入测验…`;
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
      hasPausedHere ? '断点已保存' : (nodeInfo.mastery != null ? `掌握度 ${nodeInfo.mastery}%` : '学习页'),
      `
        <div id="ef-lp-resume-slot"></div>
        <div class="ef-status" id="ef-lp-status"></div>
        <div class="ef-progress-track" id="ef-lp-prog-wrap" style="display:none"><div class="ef-progress-bar" id="ef-lp-bar"></div></div>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-lp-study-btn" type="button">刷完本节必学</button>
          <button class="ef-btn-secondary" id="ef-lp-quiz-btn" type="button" disabled>刷满掌握度</button>
        </div>
        <div class="ef-log" id="ef-lp-log" style="display:none"></div>
        <div class="ef-foot">
          ${ksUrl ? `<a class="ef-link" href="${ksUrl}">一键全自动托管全课 →</a>` : '<span>全课静态题库直连</span>'}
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
      resumeSlot.innerHTML = `
        <div class="ef-resume-card">
          <div class="ef-resume-title">断点续做 · 已暂停</div>
          <div class="ef-resume-desc">${escapeHtml(describeCheckpointSummary(p))}${p.pauseMessage ? `<br>${escapeHtml(p.pauseMessage)}` : ''}</div>
          <div class="ef-actions" style="margin-bottom:0">
            <button class="ef-btn-primary" id="ef-lp-resume-btn" type="button">继续断点托管</button>
            <button class="ef-btn-ghost" id="ef-lp-discard-btn" type="button">放弃断点</button>
          </div>
        </div>
      `;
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

    const standaloneSync = () => {
      if (localStudyRunning) return;
      const cur = readNodeState();
      const pausedNow = getPipeline()?.status === 'paused';
      ui.badge.textContent = pausedNow ? '断点已保存' : (cur.mastery != null ? `掌握度 ${cur.mastery}%` : '学习页');
      if (cur.reqTotal > 0) {
        studyBtn.textContent = cur.reqPending > 0 ? `刷本节必学（剩 ${cur.reqPending}）` : '本节必学已满';
        studyBtn.disabled = cur.reqPending === 0;
      } else {
        studyBtn.textContent = '刷完本节必学';
        studyBtn.disabled = false;
      }
      if (cur.canTest) {
        quizBtn.textContent = cur.isExempt ? '做免考练习' : '刷满掌握度';
        quizBtn.disabled = false;
      } else {
        quizBtn.textContent = cur.isExempt ? '本节免考' : '检测测验…';
        quizBtn.disabled = true;
      }
      statusEl.textContent = `「${cur.title}」必学资源待完成 ${cur.reqPending}/${cur.reqTotal}${cur.mastery != null ? ` · 最高掌握度 ${cur.mastery}%` : ''}。`;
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
          <button class="ef-btn-primary ef-danger" id="ef-mh-stop" type="button">暂停并保存断点</button>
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
    else if (typeText.includes('填空') || typeText.includes('问答')) type = 'completion';

    const sortMatch = typeText.match(/^(\d+)[.、．]/);
    const sortNum = sortMatch ? Number(sortMatch[1]) : null;

    const radioEls = Array.from(root.querySelectorAll('.radio-view li'));
    const checkboxEls = Array.from(root.querySelectorAll('.checkbox-views label.el-checkbox'));
    const fillEls = Array.from(root.querySelectorAll('.fillAnswer input, .fillAnswer textarea'));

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

  async function answerMasteryQuestion(allowFallback) {
    const dom = detectMasteryQuestionDom();
    if (!dom || !dom.titleText) return { ok: false, fallback: false, reason: '未检测到当前题目', title: '' };

    const match = findMasteryAnswer(dom.titleText);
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
      if (!targetEl.querySelector('i.checkedIcon')) {
        targetEl.click();
        await sleep(240);
      }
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
      if (!targetEl.querySelector('i.checkedIcon')) {
        targetEl.click();
        await sleep(240);
      }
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
      if (answers.length) fillList = dom.fillEls.length === 1 && answers.length > 1 ? [answers.join(' ')] : answers;
      if (fillList.length !== dom.fillEls.length) {
        if (!allowFallback) return { ok: false, fallback: false, reason: '题库未命中填空', title: dom.titleText };
        fillList = dom.fillEls.map(() => '1');
        fallback = true;
      }
      for (let i = 0; i < dom.fillEls.length; i++) {
        setInputValue(dom.fillEls[i], String(fillList[i] ?? ''));
        await sleep(160);
      }
      return { ok: true, fallback, answerText: fallback ? '[兜底占位]' : fillList.join(' | '), title: dom.titleText, blanks: dom.fillEls.length };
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

  async function submitMasteryQuiz(logFn) {
    const btn = document.querySelector('.reviewDone');
    if (!btn) return { ok: false, reason: '未找到提交按钮' };
    logFn('正在提交知识点小测验…', true);
    btn.click();

    const start = Date.now();
    while (Date.now() - start < 5000) {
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
          return { ok: true };
        }
      }
      await sleep(250);
    }
    return { ok: true };
  }

  async function initMasteryQuizPage() {
    const ready = await waitForSelector('.questionContent', 15000);
    if (!ready) return;
    // Wait for Vue2 quiz sheet to hydrate so slow networks never race with "暂无试题"
    await waitForSelector('.font-sec-style-node, .radio-view li, .checkbox-views label, .fillAnswer input', 15000);

    const pipe = getRunningPipeline('mastery');
    const ui = mountHud(
      pipe ? getStageBadgeText(pipe) : '加载题库中…',
      `
        <div class="ef-status" id="ef-mq-status">正在同步全课静态题库…</div>
        <div class="ef-meta">
          <span id="ef-mq-progress">进度 0 / 0</span>
          <span id="ef-mq-hit">命中 0</span>
        </div>
        <div class="ef-progress-track"><div class="ef-progress-bar" id="ef-mq-bar"></div></div>
        <div class="ef-actions">
          <button class="ef-btn-primary" id="ef-mq-start" type="button" disabled>${pipe ? '暂停并保存断点' : '开始自动答题'}</button>
          <button class="ef-btn-secondary" id="ef-mq-one" type="button" disabled>答当前题</button>
        </div>
        <div class="ef-log" id="ef-mq-log"><div class="ef-log-item">等待操作…</div></div>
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

    const runMasteryQuiz = async (autoSubmit) => {
      running = true;
      stopRequested = false;
      startBtn.textContent = autoSubmit ? '暂停并保存断点' : '暂停答题';
      startBtn.classList.add('ef-danger');
      startBtn.disabled = false;
      oneBtn.disabled = true;
      logBox.innerHTML = '';

      const curPipe = getRunningPipeline('mastery');
      const minMs = (curPipe?.config?.masteryMinSec || 1.0) * 1000;
      const maxMs = (curPipe?.config?.masteryMaxSec || 2.4) * 1000;

      const sheetBtns = Array.from(document.querySelectorAll('.font-sec-style-node')).filter((el) =>
        /^\d+$/.test((el.textContent || '').trim())
      );
      const total = sheetBtns.length;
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
          const btns = Array.from(document.querySelectorAll('.font-sec-style-node')).filter((el) =>
            /^\d+$/.test((el.textContent || '').trim())
          );
          if (btns[i]) {
            const curDom = detectMasteryQuestionDom();
            const targetSort = Number(btns[i].textContent.trim());
            if (!curDom || curDom.sortNum !== targetSort) {
              const prevSig = curDom ? `${curDom.sortNum}|${curDom.titleText}` : '';
              btns[i].click();
              await waitForMasteryQuestionChange(prevSig);
            }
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

        await sleep(650);
        if (autoSubmit) {
          statusEl.textContent = `已完成 ${done} 题（命中 ${hits}），正在提交…`;
          await submitMasteryQuiz((m, ok) => appendHudLog(logBox, m, ok));
        } else {
          statusEl.textContent = `全部完成：共 ${done} 题，命中 ${hits} 题。核对后可点击右上「提交作业」。`;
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
      statusEl.textContent = `【${getStageBadgeText(pipe)}】全课静态题库已就绪（${loaded.totalUnique} 题），即将自动作答…`;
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
          <button class="ef-btn-primary ef-danger" id="ef-pt-stop" type="button">暂停并保存断点</button>
        </div>
      `
    );
    const statusEl = ui.q('#ef-pt-status');
    ui.q('#ef-pt-stop').addEventListener('click', () => {
      cancelled = true;
      pausePipeline('user', '已在测验报告页暂停，进度已保存。');
      statusEl.textContent = '已暂停并保存断点。';
    });

    await sleep(1600);
    if (cancelled || token !== currentRouteToken || !getRunningPipeline('mastery')) return;

    const text = document.body.innerText || '';
    const bestMatch = text.match(/最好成绩\s*(\d+)%/) || text.match(/(\d+)%\s*掌握度/);
    const totalMatch = text.match(/总题数\s*(\d+)/);
    const rightMatch = text.match(/已答对\s*(\d+)/);
    const bestMastery = bestMatch ? parseInt(bestMatch[1], 10) : 0;
    const totalQ = totalMatch ? parseInt(totalMatch[1], 10) : 0;
    const rightQ = rightMatch ? parseInt(rightMatch[1], 10) : 0;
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
