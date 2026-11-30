# EngForge

**Engineering Training Question Bank & Automation Suite** — 西北农林科技大学 2026 年 11 月开展的工程训练智慧树课程全课静态题库与自动学习脚本。

- **在线站点**：[https://mjy.js.org/nwafu-engforge-2026/](https://mjy.js.org/nwafu-engforge-2026/)
- **章节作业静态题库 JSON（297 题）**：`https://mjy.js.org/nwafu-engforge-2026/data/questions.json`
- **全课掌握度静态题库 JSON（984 题）**：`https://mjy.js.org/nwafu-engforge-2026/data/mastery-questions.json`
- **OCS 题库配置（完整离线版）**：`https://mjy.js.org/nwafu-engforge-2026/data/ocs-config.json`
- **OCS 题库配置（在线精简版）**：`https://mjy.js.org/nwafu-engforge-2026/data/ocs-config-online.json`
- **独立全自动脚本（v2.1.5）**：`https://mjy.js.org/nwafu-engforge-2026/userscript/engforge-zhs.user.js`
- **开发与复用指南**：[docs/WORKFLOW.md](./docs/WORKFLOW.md)

## 题库概览

全课共计收录 **1,088 道唯一题目**（严格脱敏、零个人隐私，纯静态 JSON）：

1. **11 项章节作业固定卷（`data/questions.json` · 297 题 · 满分 100.0 分）**：经验证全部 11 份作业均为固定组卷（`examPaperType: "ASSIGN"`，仅开启题目乱序），覆盖率 100%：
   - 单选题：111 题 · 多选题：6 题 · 判断题：64 题 · 填空客观题：116 题（含 4 张本地镜像配图，8 道无序并列空/同义词题已清洗）
2. **91 个知识点掌握度小测验题库（`data/mastery-questions.json` · 984 题，净新增 791 题）**：覆盖全课 67 个必测知识点与所有带练习题的免考知识点（含 1 张新增本地镜像配图，14 道多空并列/同义词填空已清洗，题池槽位覆盖 98.92%）。

## 使用方式

1. **安装独立全自动脚本（推荐）**：打开主页点击「安装脚本」，通过 ScriptCat 或 Tampermonkey 安装后进入课程「知识学习」或「任务·作业·考试」页面即可使用：
   - **一键三阶段全自动托管**：在「知识学习」页自由勾选并一键串行完成（自动按最省时顺序执行）：
     1. **自动刷必学课**：仅扫描并完成 91 个知识点的 `必学资源`（自动跳过 312 项选学资源），资料/PPT/电子书点击即完成，必学视频支持静音 `1.0x / 1.25x / 1.5x` 官方倍速自动播放；
     2. **章节测验全自动满分连刷**：动态识别剩余未完成作业，支持自定义拟真作答间隔与卷间间隔、知情同意确认与 **100% 保满分安全阀**（确认本卷全部命中且进度 100% 后自动提交），并顺带拉满 54 个重叠知识点掌握度；
     3. **知识点小测验补齐剩余掌握度**：直连全课 1,088 题静态题库，首轮全对直达智慧树模型上限（96%–98%），自动跳过免考、无题与已达标节点。
   - **跨刷新/重启断点续做**：任意页面可随时「暂停并保存断点」，关闭浏览器或遇到平台验证码/安全弹窗时自动保存进度并安全暂停（绝不绕过验证码），恢复后自动结合最新服务端进度无缝续跑。
2. **接入现有 OCS 网课助手**：打开主页按需切换并一键复制 OCS 题库配置，粘贴到 OCS「通用 → 全局设置 → 题库配置（自定义题库）」保存即可：
   - **完整离线版**（`ocs-config.json`）：297 题内联本地匹配，零网络请求、0 安全警告。
   - **在线精简版**（`ocs-config-online.json`）：仅约 2 KB，每答一题向本站请求一次 `data/questions.json`，题库更新自动生效（OCS 保存时会弹一次 `document` 安全提示，点确认即可）。

## 仓库目录与维护命令

- `raw/homeworks-sanitized.json` / `raw/mastery-sanitized.json`：脱敏后的原始作业与全课掌握度题库数据（已彻底移除个人学号、姓名与作答记录）
- `scripts/scrape-zhs.mjs` / `scripts/scrape-mastery.mjs`：Chrome CDP 章节作业与 91 知识点掌握度题库抓取脚本（均自动脱敏）
- `scripts/analyze-homeworks.mjs`：固定卷/随机卷与题型法证分析脚本
- `scripts/build-data.mjs`：答案清洗与全部静态题库及双模式 OCS 配置构建脚本
- `scripts/verify-all.mjs`：隐私脱敏、清洗校验、OCS 安全检测、297/297 题双模式 OCS 仿真、984 题掌握度库、本地配图与脚本语法全量校验
- `docs/WORKFLOW.md`：完整开发流程、刷课/掌握度机制分析与清洗依据说明

```bash
node scripts/analyze-homeworks.mjs
node scripts/build-data.mjs
node scripts/verify-all.mjs
```

## License

MIT — 独立自动脚本基于 [OCSJS](https://github.com/ocsjs/ocsjs) 智慧树答题逻辑精简改编。
