# AGENTS.md

## 项目概况

- 雨课堂（yuketang.cn 及各院校域名）自动刷课的 Tampermonkey 油猴脚本，主体为单文件 `yuketang.js`，IIFE 结构，无构建步骤；改动后导入油猴即可生效。`tests/` 下提供零依赖 Node.js 回归测试。
- 注释、日志与提交信息使用简体中文。
- 版本号在 `Config.version`，发布时同步更新 `releaseLog.md` 与 `README.md`。
- 修改后用 `npm run check` 校验语法、`npm test` 运行回归测试；测试只在 Node.js 环境经 `module.exports` 导出内部对象，浏览器/油猴环境继续自动执行 `boot()`。

## 代码结构

IIFE 内按依赖顺序组织：`Config` → `Utils` → `Store`/`Session` → `createPanel`（UI）→ `RateUnlock`/`PauseGuard`/`PageRestore`（页面修改与还原）→ `Player` → `AiWorkspace` → `preventScreenCheck` → `Solver` → 三个 Runner → `start`/`stopBrushing`/`boot`。
UI 面板实例 `panel` 为全局单例，各模块直接引用，不逐层传参。

## 主要功能与实现

### UI 面板（createPanel）

- 悬浮 iframe 面板：日志输出（log/warn/error）、拖动与最小化、底部按钮（脚本设置/清除课程进度缓存/开始刷课/停止刷课/重新加载）。
- 脚本设置四组配置：AI 接入（URL/Key/Model/接口格式/鉴权方式）、功能开关（AI 答题/OCR/自动评论）、视频倍速（目标倍速与各修改点开关）、刷课流程（自动切换任务点、停止后还原修改）；保存经 `Store.set*Conf` 持久化到 localStorage。

### 配置与会话（Config、Store、Session）

- `Config`：版本号、默认倍速、PPT 翻页间隔、localStorage 键名。
- `Store`：刷课进度缓存（`getProgress`/`setProgress`/`removeProgress`）、AI/功能/倍速/流程配置读写、跨页自动续跑标记（`setPendingAutoStart`/`getPendingAutoStart`/`clearPendingAutoStart`）、pro/lms 集数计数。
- `Session`：停止状态持久化（`isStopped`/`begin`/`stop`），重新加载或其它标签页不自动恢复刷课；`sessionEpoch` 在每次开始/停止时轮换，`isActive(token)` 让旧 Runner 的等待/轮询/重试在停止后立即重启时也不会复活。

### 视频倍速（Player.applySpeed、RateUnlock、AiWorkspace.keepAlive）

- `Player.applySpeed(media, autoplay)`：接管媒体并设速——按钮路径改写 xt 播放器速度按钮（`data-speed`/`keyt` + 模拟 mousemove + click）或直设 `playbackRate`；`autoplay` 为真时先设静音音量并通过 `startPlayback` 受控起播（旧版调用默认最多 3 次、可返回控制器供测试/调用方停止）。
- `Player.startPlayback(media, shouldRun, { retryDelay, maxAttempts })`：统一的起播重试器。创建时捕获 `Session.current()` 代次，只有会话代次仍有效、任务仍有效、媒体仍连接且未结束/临近结尾时才尝试 `play()`；即使 legacy 调用方丢弃返回的控制器，停止后立即重启也会让旧定时器/迟到 Promise 永久失效。处理同步异常与 Promise 拒绝，首次失败告警一次，退避等待期间 `kick` 不抢跑，成功播放后停止排程；`stop()` 清除定时器并让迟到回调失效。
- `RateUnlock.ensure`：包装媒体元素的 `playbackRate` setter，拦截低于目标倍速的非手动回写（雨课堂 xt 播放器限速定时器的回写）；`isUserGesture` 放行用户手动调速；每次安装/接管会更新 `lease` 并返回只释放当次租约的闭包，旧清理调用不会误拆后来者的包装；`uninstallAll` 还原全部。
- `AiWorkspace.keepAlive`：播放期间维持静音、倍速与起播（保活）；接管新媒体的同时先释放上一媒体的 `PauseGuard`、`RateUnlock` 与播放重试器，停止时只清理自己的当前租约/控制器；若当前媒体的包装被保存设置/手动还原卸载，下一拍会检测并补装。每个新媒体接管后立即由 `Player.startPlayback` 起播，被拒后按间隔重试；切换媒体或停止即取消旧媒体的待重试播放。`PageRestore` 的媒体快照保留到停止刷课时统一还原。

### 防暂停与防切屏（Player.blockPause、PauseGuard、preventScreenCheck）

- `PauseGuard.install`：把媒体的 `pause` 替换为空方法，刷课期间吞掉页面的暂停动作，避免"页面暂停→脚本恢复"互相打架；放行判定（停止刷课/视频结束/临近结尾/任务完成）随任务安装，并返回带 `lease` 的定向释放闭包；旧任务清理只释放自己的租约，`uninstall`/`uninstallAll` 可显式强制还原。
- `Player.blockPause(media, shouldResume, { autoPlay, retryDelay })`：安装暂停拦截；`autoPlay` 默认开，旧版 V2/ProNew 由它调用 `startPlayback` 起播并重试；AI 路线传 `autoPlay: false`，统一由 `keepAlive` 的受控起播器负责视频/音频 `play()`，避免双重调用。返回清理函数会停止自己的播放控制器并释放自己的暂停租约。
- `preventScreenCheck`：拦截 `visibilitychange`/`blur`/`pagehide` 监听并伪造页面前台状态，阻断切屏引发的惩罚性暂停；还原入口登记在 `PageRestore.screenCheckUndo`。

### 页面修改还原（PageRestore）

- `snapshotMedia`/`snapshotNode` 记录倍速/音量/静音与速度按钮 DOM 的原值；`restoreAll` 统一还原媒体状态、按钮 DOM、倍速/暂停拦截包装（`RateUnlock.uninstallAll`、`PauseGuard.uninstallAll`）与防切屏包装，由停止刷课流程调用，受"停止刷课后还原修改"开关控制。

### AI 答题（Solver）

- `resolveAnswerMode`：按 OCR 开关选择 ocr（截图经 Tesseract 识别）或 vision（截图直传多模态）路径。
- `capture`/`recognize`/`toImagePayload`/`prepareQuestion`：html2canvas 按元素尺寸动态缩放截图、复用单个 Tesseract worker 做 OCR、截图压缩为 JPEG 负载、按模式产出题目输入。
- `buildTextPrompt`/`buildVisionPrompt`：两种答题提示词。
- `parseAnswer`/`validateAnswer`：提取最后一个明确答案，兼容 Markdown 加粗与“为/是/：”等写法，跳过“错误答案”等干扰项；校验字母范围与单选题只能有一个答案。
- `extractResponseText`/`requestAI`：统一调用 OpenAI/Anthropic 兼容接口，支持 Anthropic 多文本块并忽略 thinking 块；认证头、题目与响应正文不写入控制台日志。
- `askAI`：读取并清洗 AI 配置（bearer/x-api-key 鉴权），通过 `requestAI` 发送请求；`Session.stop()` 会中止在途请求。
- `autoSelectAndSubmit`：解析答案后复用调用方传入的选项元素勾选、补发 `change` 事件（兼容站点恢复草稿勾选态但不记录答案），并重新读取最终勾选态，全部符合目标后才点击提交；`Utils.humanClick` 支持停止时取消尚未发出的点击，返回 `{ selected, submitted, fingerprint, reason?, stopped? }`（提交前指纹用于判断页面是否自动切题）。
- 新版 `solveExerciseQuestion` 将请求、解析、勾选核验视为同一次尝试，失败会重新请求；仅核验通过并已提交的答案写入缓存，停止、失败或缺少提交按钮时立即收尾。旧版 V2 `handleHomework` 同样响应停止并在重试耗尽或缺提交按钮时停住，不跳过未答题目。`AiWorkspaceRunner` 在任何题目失败时设置 `shouldStop` 并留在当前任务点，不再自动切下一个任务。

### 页面流程（三个 Runner）

- `V2Runner`（*/v2/web/*）：目录列表逐项处理——视频（`handleVideo`）、批量区（`handleBatch` → `playMediaItem`/`autoCommentItem`/`handleHomework`）、课堂（`handleClassroom`）、课件与 PPT（`handleCourseware` + `waitCoursewareVideo`）；`checkCompletionStatus` 判完成，`updateProgress` 维护进度缓存。
- `ProNewRunner` / `ProOldRunner`（*/pro/lms/*）：逐集播放（视频/图文/讨论/作业分流），ProOld 仅点击条目转发到新标签页。
- `AiWorkspaceRunner`（*/ai-workspace/lms-graph/*）：按 `AiWorkspace.getRoute` 路由处理视频/音频（`handleMedia`）与作业（`handleExercise` → `solveExerciseQuestion`，提交后只等页面自动切题并渲染稳定（`waitNextQuestion`），不点击下一题/题号；当前题已完成时才用 `openNextUnansweredTab` 单击一次下一个未作答题号）；`handleMedia` 的起播确认与播放完成轮询在 `getMedia()` 切换到新元素时重置 `startTime` 并把 `ended` 监听迁移到当前媒体，避免沿用旧媒体计时误判超时或提前完成；`autoSelect`/`handleNext` 推进任务点，`returnToSource` 返回课程目录窗口继续。
- `haltIfNoAutoSwitch`：受"自动切换下一个任务点/切换界面"开关控制，关闭时停在当前页面并清除跨页续跑标记。

### 公共工具

- `Utils`：`sleep`/`poll`/`safeJSONParse`/`isProgressDone`/`getCurrentClassroomId`/`returnUrl`/`isSupportedLearningPage`/`waitForMountTarget`/`getDDL`/`dismissPopups`。
- `AiWorkspace`：路由解析（`getRoute`）、媒体选取（`getMedia`）、播放完成判定（`isPlayerDone`）、作业定位（`getExerciseContainer`/`getExerciseQuestionBody`/`getExerciseQuestionTabs`/`isExerciseAnswered`/`getExerciseOptions`/`getExerciseFingerprint`/`confirmSubmitDialog`）、可见性与文本规范化（`isVisibleElement`/`normalizeText`）。
- `Player`：`isNearEnd`/`mute`（先快照原始状态，再仅在未静音时单击一次原生 toggle 按钮，并用 `muted = true`、`volume = 0` 幂等保底；重复调用不会解除静音）/`waitForEnd`。

### 启动与会话控制（boot、start、stopBrushing）

- `boot`：iframe 防护、挂载面板、按 `Store.getPendingAutoStart` 与课堂 ID 判定跨页自动续跑。
- `start`：记录续跑标记，按页面类型创建对应 Runner 启动。
- `stopBrushing`：停止会话、清除续跑标记，并按开关还原页面修改。
