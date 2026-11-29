# 方案 v2（已批准）：让 LearnHarness 更适合学机器学习 / 数学

> 状态：2026-11-28 经所有者批准，按阶段实现中。
>
> 已定的决策：
>
> | 编号 | 决策 |
> |---|---|
> | D1 | 隔离执行：内置 Pyodide，跑在 Chromium 沙箱页里 |
> | D2 | 只留在 fork |
> | D3 | 打包 Noto Sans SC |
> | D4 | 允许 agent 用 Python 核对自己算的数 |
> | D5 | 两种出图方式都要，按图的复杂度选 |
> | — | 修复顺带发现的现存问题 |
>
> 未扫描真实会话（未获同意）。第 6 节的默认值已随方案一并批准。

## 阶段 1：公式与 TikZ（不依赖 Python）

**1.1　ML 宏表**：`src/core/tex-macros.ts` 是唯一一份宏表。

- 三处调用点都要**每次调用拷一份**：
  - rehype-katex：在 `transcript-math.ts` 的 transformer 里拷，因为 Streamdown 会缓存 processor；
  - 恢复层探针：`content-reader.ts` 的 `knownTexCommand` 和 `canParseTex`；
  - Temml：只传它自己没有的那些名字。
- 宏清单：
  - `\E \Var \Cov \KL \softmax \sigmoid \relu \diag \rank \sgn \indep \tr \Tr \Q \C \hdots \mbox`
  - `\norm`、`\abs`：用 `\@ifstar` 实现，支持可选的尺寸参数
  - `\DeclareMathOperator`（后经批准，也支持带星号的 `\DeclareMathOperator*`，见第 7 节）
  - `\label`：直接吞掉
  - `\mathbbm`、`\mathds`：映射为 `\mathbb`
- **指示函数**：`\1`、`\mathbbm{1}`、`\mathds{1}`、`\mathbb{1}` 都显示为 𝟙。
  - 用的是 Unicode 字符，靠系统字体回退；macOS 已验证。
  - `\mathbb{1}` 那条走显示层改写。
- `\newcommand` **作者优先**：名字已定义就当 `\renewcommand`，否则当 `\providecommand`。这样也修好了 `\newcommand{\R}`。
- v1 不做 `\dv`、`\pdv`，也不做 mhchem。
- 验收：用 171 条语料和星号、可选参数这些变体，分别跑真实的 MessageResponse 和 ToolContentResponse，外加恢复探针。

**1.2　`$$` 规范化**：只处理顶格的行，带缩进的保持现状（上游规则）。

- 单独一行的 `$$…$$` 改为按公式块显示。
- 开头那行带内容的 `$$x⏎$$` 拆开，防止整块消失。
- 结尾 `$$` 和内容在同一行的情况，要改 `readContentSpans`，这个函数恢复层也在用。**我先做原型；如果恢复层的测试套件有退化，就砍掉这一条。**

**1.3　`send_to_user` 正文**

- 只跑作用于数学的修复：`restoreMathEscapes`、`healOverescapedCommands`。**不跑** `recoverDocumentLayout`。
- 结果用 memo 缓存。
- 加一个测试：正文里字面的 `\n` 保持原样。
- 同步更新 `docs/tool-content-recovery.md:7`。
- 已知限制：display 公式里以 `\n` 开头的命令仍然修不好。

**1.4　小修**

- 加一行 CSS：`.lh-prose { counter-reset: katexEqnNo mmlEqnNo }`。
- KaTeX 设 `strict: 'ignore'`。

**1.5　提示词：书写规范**

- `shared/40-formatting.md` 加约 400 字符：
  - 金额写成 `\$`；
  - 表格里的数学不写裸 `|`；
  - mermaid 标签里可以用 `$$…$$`；
  - 一个符号只有一个含义，回引公式时用 `\tag{n}`。
- `teacher/20-teaching.md` 加一句：首次出现时说明维度和约定。
- 要更新的测试：`tests/practice-agents.test.ts:415`。

**1.6　rich-code-blocks**

- 注入两行 `\DeclareFontShape`，修好 `\boldsymbol` 卡死。
- 补 bm.sty。
- fillbetween、groupplots、polar、statistics 这几个库：**先用 1.16 原版文件编译测试，通过了才放进来。**
- 指令加三条：
  - 单行不超过约 4k 字符；
  - 标签只用 ASCII 和数学符号，中文写在正文里（TikZ 引擎不支持中文）；
  - 等高线、迭代轨迹这类图交给 Python。
- 改完要跑 `npm run plugins:build-core` 和 `test:browser`。

## 阶段 2：顺带发现的现存问题

1. **helper 弹窗漏洞**：在 `electron/main.cjs` 的 browser-service 分支里：
   - 给所有 webContents 设 `setWindowOpenHandler(deny)`；
   - 再加一个默认拒绝的 permission handler。

   现状是 demo 里的代码能弹出可见窗口，访问任意 URL。
2. **标准解泄漏**：练习出题卡片在流式输出时，展开就能看到 modelSolution。
   - 改法：LiveToolCard 遇到 `problem`、`python` 时只显示转圈和标签，不显示输入内容。
   - 插件练习题的出题工具也要逐一核对。
3. **coding-questions 密钥外泄**：测试进程现在会继承 API key 和桌面密钥。
   - 改法：spawn 时去掉名字匹配 `KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL` 的变量，以及 `LH_DESKTOP_*`。
   - 这只是纵深防御，进程仍然以你的用户权限运行。
4. **puppeteer 拦截 bug**：worker 内发出的请求会被路由到错误的会话。
   - 目前只是推断 demo 会受影响，**先复现，复现了再修**。
5. **`visual` 的两个小问题**：
   - 找不到浏览器时整个制图都拒绝，改为只有用到 Python 才需要浏览器；
   - 修正头部那段过时的注释。

## 阶段 3：Python（隔离的 Pyodide）

**3.1　资源**

- Pyodide 314.0.8，加 numpy、matplotlib、sympy 的 wheel，约 31 MB：
  - 由 `scripts/setup-pyodide.mjs` 下载，按 `pyodide-lock.json` 校验 sha256；
  - 放在 `vendor/pyodide/`，不进 git；
  - dev 和 build 时如果缺失，就自动执行一次。
- Noto Sans SC 的 GB2312 子集，常规体加粗体约 3.1 MB：连同 OFL 许可证一起提交到 `vendor/fonts/`。
- 改 `next.config.ts` 的追踪配置，在 `build-server.mjs` 里加检查，补上第三方许可证说明（MPL-2.0、OFL）。

**3.2　执行器 design P**：Pyodide 跑在 helper 页面的主线程，每次调用都是新文档，和 demo 验证串行执行。

- 资源投递：从内存直接应答请求（阶段 2 修复 puppeteer 拦截 bug 后，改用浏览器级会话上的 `Fetch.fulfillRequest`，与原先的 `request.respond` 等价），必须带 ACAO 头和 `application/wasm`；其它请求一律拦截。
- 页面加 meta CSP。
- 中断：
  - 任务开始前先建好 CDP session；
  - 超过期限就 `Runtime.terminateExecution`，再把文档退掉；
  - 这招不行就杀掉 helper 再重启，约 0.4 秒。
- 再赛跑 renderer 崩溃事件；弹窗自动关闭。
- 期限 20 秒，排队时间也算在内；puppeteer 的 `protocolTimeout` 设为 60 秒。
- 找不到 Electron helper 就拒绝执行，**绝不**退回带 `--no-sandbox` 的系统 Chrome。
- 每段代码前自动执行一段 Python 前置：
  - 用 Agg 后端；
  - 按实测的加固写法把中文字体设为首选；
  - 默认开 constrained 布局；
  - SVG 用 path 模式，固定 hashsalt；
  - 输出限长，并生成一份文字版图形报告：坐标轴范围、标题和标签、图例、空图警告、缺字警告。
- 耗时：每次约 2.3 秒；第一次 import sympy 再多约 1.4 秒。

**3.3　同步工具 `python`**（老师和练习可用）

- 输入：`code`，加一个 `show`，默认 false。
- 返回给模型：stdout/stderr 和图形报告，**只有文字**。
- 学习者**永远看不到代码和 stdout**：
  - `show:false`：只显示一行灰字“已用 Python 核对”；
  - `show:true`：图以 PNG 快照显示，白底，可下载、可全屏；
  - 练习里一律不显示图。
- 要改的注册点：
  - `CONVERSATION_TOOL_NAMES`
  - `ACTIVITY_LABELS`，用 `tr` 写中英两版
  - `TOGGLEABLE_TOOLS`：设置里可以关，默认开
  - `artifactRenderers` 里注册新的 `python-card`
  - 练习的工具注册表

**3.4　`visual` 制图子代理接入 Python**

- 加一个 `run_python` 工具：matplotlib 输出 path 模式的 SVG，直接作为当前文档。之后仍然走原来的“渲染 → 看图 → 修改”循环，交付时用 VisualCard。
- 验收图：等高线图叠加梯度下降轨迹。

**3.5　提示词**

- 新增 `teacher/45-python.md`：
  - 先自己算，再用 python（`show:false`）核对答案、例题里的数和标准解；
  - 两边结果不一致就重新推导；
  - 简单的图用 `show:true`；
  - 字体已经配好，不要再设；没有网络；每次调用都是新环境。
- `teacher/50-demos.md` 加分流规则：
  - 简单的标准图 → `python` 直接出；
  - 复杂、需要标注、必须精确的图 → `visual`，它会跑 Python 并看图检查；
  - 需要拖动的 → `demo`；
  - 表达结构的 → mermaid。
- `practice/00-base.md`：出题前先核对标准解；可以把学习者给的表达式代入测试点核对；结果绝不展示给学习者。
- `shared/15-accuracy.md` 不改。

**3.6　测试与文档**

- 单元测试，加一个 Python 冒烟测试，并接入发布流程里的 `smoke-demo-runtime --browser`。
- `docs/architecture.md` 新增一节说明。
- 在运行中的应用里实际测一节 ML 课。

## 4. 验证门

- 改 Next 相关代码之前，先读 `node_modules/next/dist/docs`。
- 每个阶段都要过：`npm test`、`npm run lint`、`npm run typecheck`；插件改动还要跑插件自己的 tests 和 `test:browser`；涉及打包的跑 smoke。

## 5. 不在 v1

- SymPy 判分题型
- 学习者 LaTeX 预览
- MathML
- 记号表
- 练习和摸底出图
- demo 依赖库离线化
- 手写板指令
- 模型看图（以后可以对支持图片、且不是自定义端点的模型开放）
- scipy、sklearn、pandas
- 常驻 Python 会话（v2）

## 6. 默认值（已随方案批准）

- 第 1.1 节的宏清单和指示函数处理
- `\newcommand` 作者优先
- 公式编号按每块 `.lh-prose` 计数
- 模型不看 python 画的图
- `python` 在设置里可以关，默认开
- 无网络、无状态
- 期限 20 秒，`protocolTimeout` 60 秒
- 包只装 numpy、matplotlib、sympy
- 字体：GB2312 子集的常规体加粗体，无论界面语言，中文字体都设为首选
- Pyodide 不进 git，字体进 git
- TikZ 类别保持默认关闭，你在 设置 → 核心插件 里自己打开
- 在新分支 `ml-math-support` 上开发，每一步一个 commit，不 push
- 定稿保存为 `docs/ml-math-plan.md`

## 7. 实施中追加的决定（均经所有者批准）

- **提示词**：
  - 书写规范：金额写成 `\$`；表格里的数学不写裸 `|`；一个符号只有一个含义；回引公式用 `\tag{n}`；mermaid 标签里可以用 `$$…$$`。
  - 新记号首次出现时，说明含义和形状。
  - “说人话”（这一条盲测过：3 个场景全部胜出）：
    - 语气规则加一条正面要求“plain speech”，并写明“通俗不等于粗糙”；
    - 格式规则不再要求尽量加结构；
    - 教学规则写明“tight is not cryptic”；
    - 中文规则要求写自然的中文口语，不要翻译腔。
- **阶段 1 收尾**：
  - 选项、表格这类短标签和题目预览条，不做 `$$` 提升；
  - 公式的复制按钮不再嵌进可点击元素里；
  - 疑似少打反斜杠的单行 `$$\nabla…$$` 继续显示报错；
  - 支持 `\DeclareMathOperator*` 和 `\newcommand*`；
  - 随 bm.sty 一起附带 LaTeX Tools Bundle 源码；
  - TikZ 指令加上 `\bm`、标签只用 ASCII，并说明它算不出函数的等高线（只能根据给定数据画，即 contour prepared；最初那句“画不了等高线和迭代轨迹”实测不准，已更正）。
- **阶段 2 收尾**：
  - 后台验证页不允许自己跳出 about:blank，并改用独立的浏览器配置目录；
  - 服务器给插件练习题的出题调用打标记，网页不再显示出题调用的输入；出题中途被打断的题只显示题干；
  - 出题时的进度文字显示“正在出题…”；
  - 发布前的 demo 测试加一项 worker 检查。
  - 插件 API 新增的两个字段沿用实现时的命名：`lhProblemPoses`、`pluginProblemPose`。
  - 出题调用执行完、这一轮还没结束时，卡片显示“只有题干”，和内置的 `problem` 一致。
  - 后台验证页的调试端口若抽到 65535 就重新挑一个（Electron 44 会忽略这个端口）。
- **控件范围（阶段 1 收尾的修正）**：只在答题选项里隐藏控件，因为只有那里会把按钮嵌进按钮；其他标签位置保留控件，只是不做 `$$` 提升。
- **阶段 3 措辞**：`python` 工具说明、`visual` 工具说明、`visual` 子代理指令、`teacher/45-python.md`、`teacher/50-demos.md`、`practice/00-base.md` 的原文都已逐条批准。
- **不改动**：coding-questions 的测试进程在 macOS 上仍能用 ps 看到服务器启动时的环境变量。同一用户的任何程序本来都能做到，不属于 SECURITY.md 定义的安全范围。
- **阶段 3 收尾**：
  - helper WebRTC 策略设为 `disable_non_proxied_udp`（Electron 44 的 CSP 拦不住 WebRTC），`docs/development.md` 记录 TURN over TCP 残留风险及 v2 独立窗口/会话方案；
  - `vendor/licenses/` 补齐 CPython 3.14.2 的 `LICENSE` 与 `Doc/license.rst`（合并第三方软件声明），登记到 `vendor/THIRD-PARTY.md`，`scripts/build-server.mjs` 要求 `vendor/licenses/` 下全部许可文件都进入独立包；
  - `svgViewport` 和 `svgNaturalWidth` 按 `1pt = 4/3 px` 解析 `pt` 尺寸；`renderSvg` 将渲染长边上限压在 `4096 px`（等比缩放、仅作用于渲染，不改保存的 SVG，`viewBox` 决定高度时同样受限）；
  - `visual` 制图子代理：提供 `run_python` 时采用获批的 `Workflow` 与强制看图提示措辞，`teacher/50-demos.md` 改为“手写或用 Python 计算”；运行时文件缺失时不向 `visual` 声明或提及 `run_python`；运行中途沙箱/助手失败时只返回固定一句提示，细节仅记服务端日志；
  - `python` 工具卡片（`python-card.tsx`）：运行未成功（Python 报错、超时、中止、中断或载荷异常）时前端不渲染任何内容，模型仍可读到错误；成功核对或 `show: true` 但无图显示时保留“已用 Python 核对”；
  - `python` 工具结果末尾附带 `show: true` 确认行（`Shown to the learner: N figure(s).` / `No figure was open; nothing was shown.`（脚本报错但未开图时同样附带）/ `Not shown: practice never shows figures.`），通过 `openFigures` 区分确实未开图与已开图但被丢弃或沙箱无响应；
  - 设置里关闭 `python` 工具时，提示词组合同时省略 `teacher/45-python.md` 和从 `practice/00-base.md` 拆出的 `practice/05-python.md`（设置界面仍列出并可编辑）。
