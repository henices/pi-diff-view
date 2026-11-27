# pi-diff-view

**简体中文** | [English](README.md)

为 Pi 的 `edit` 和 `write` 工具提供由 Shiki 驱动的 unified diff，并提供交互式 `/diff` 查看器，用于浏览工作区改动、会话轮次和提交历史。

![交互式 /diff 详情视图](preview/readme-diff.png)

## 功能

### 工具渲染

- 准确的 `+N -N` 增删统计、紧凑的行号栏、铺满终端宽度的增删背景，以及对齐的长行换行。
- 使用 Shiki 高亮上下文行和新增行，并在 truecolor 与 ANSI-256 模式下逐 token 提供 WCAG 4.5:1 对比度保护。
- 增删背景直接使用 Pi 主题色；自定义或未映射主题自动回退到 Pi 语法颜色，不会退回固定的 GitHub Dark。
- 对成对的单行替换使用粗体进行词级强调，不引入额外的背景色。
- 大型 diff 可折叠，展开快捷键读取 Pi 的 `app.tools.expand` 键位配置。
- `write` 参数流式生成期间即可用鼠标展开，后续内容 delta 会继续显示，并与宿主的展开状态保持同步。

本扩展只改变展示，不替换工具执行逻辑，也不改变发送给模型的结果。`edit` 使用工具结果中的真实 diff；`write` 将写入内容显示为中性背景上的全新增预览。

### 交互式 `/diff` 查看器

在 Pi TUI 中运行 `/diff`，使用 `←`/`→` 或 `Tab` 切换以下视图：

- **All Changes**：已暂存、未暂存和未跟踪的工作区文件。
- **Per Turn**：按会话轮次分组的 `edit` 和 `write` 改动。`bash` 等其他工具产生的改动不在其中。
- **Commit Tree**：一个工作副本节点，以及最多 500 条提交记录。

| 按键 | 作用 |
| --- | --- |
| `↑`/`↓`、`k`/`j` | 移动列表选择或详情光标 |
| `space`/`b`、`PgUp`/`PgDn`、`ctrl+f`/`ctrl+b`、`ctrl+u`/`ctrl+d` | 整页或半页移动 |
| `g` / `G` | 跳到首行 / 末行 |
| `Enter` | 打开选中项 |
| `d` / `q` | 直接打开 diff；从详情返回列表 |
| `n` / `p` | 跳到下一个 / 上一个变更或搜索匹配 |
| `←` / `→` | 在详情视图中切换文件 |
| `F` | 轮换完整 diff → 只看变更 → 整文件 |
| `ctrl+o` | 在完整 diff 模式中折叠或展开上下文 |
| `/` | 搜索文件内容、轮次/提交标题或当前详情 |
| `Esc` | 清除搜索、返回上级，或从根列表退出 |

详情视图复用工具渲染器，包括主题色、Shiki 高亮、词级强调和全宽背景。

只有 Git 仓库提供 All Changes 和 Commit Tree 数据；非 Git 目录仍可使用 Per Turn。merge 提交可能没有文本差异。二进制和超限文件会显示说明，而不是原始字节或被截断的文本。整文件视图最多显示 20,000 行源码。未跟踪文件以及没有 HEAD 的仓库中的文件，预览上限为 2 MiB。

Per-Turn 的整文件模式读取当前磁盘内容。如果后续轮次修改了同一文件，历史变更标记可能不再对齐。本查看器有意不提供审查评论或发送给 agent 的功能。

## 环境要求

- Node.js `>=22.19.0`
- 支持扩展的 Pi
- 工作区和提交视图需要 Git
- 支持 Unicode 和 ANSI 颜色的终端；truecolor 可呈现完整主题色板

## 安装

### 作为 Pi Git 包安装

直接从 GitHub 安装 `v0.1.0` 版本：

```bash
pi install git:github.com/henices/pi-diff-view@v0.1.0
```

### 从源码安装

```bash
git clone https://github.com/henices/pi-diff-view.git
cd pi-diff-view
npm ci
pi -e ./index.ts
```

如需让用户扩展目录自动发现此源码目录：

```bash
mkdir -p "$HOME/.pi/agent/extensions"
ln -s "$PWD" "$HOME/.pi/agent/extensions/pi-diff-view"
```

Pi 不会为本地包自动安装依赖，因此本地源码目录必须自行运行 `npm ci`。

## 开发

```bash
npm ci
npm test
node --test tests/render.test.ts
node --test tests/diff-viewer.test.ts
```

贡献指南见 [CONTRIBUTING.md](CONTRIBUTING.md)，模块边界和渲染约束见 [AGENTS.md](AGENTS.md)。

### 静态预览

预览工具需要 Python 3、Playwright 和 Chromium。请在本地虚拟环境中安装：

```bash
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements-dev.txt
python -m playwright install chromium
```

调整样式后，生成并检查 `preview/current.png`：

```bash
npm run preview
python3 scripts/preview.py /path/to/theme.json
PI_DIFF_VIEWER_PREVIEW=1 npm run preview
```

默认预览使用锁定的 Pi 开发依赖中附带的 `dark` 主题。第一个参数可指定自定义 Pi 主题 JSON。`preview/current.png` 是生成文件，已被 Git 有意忽略。

### 实机 TUI 截图

实机截图工具支持 Linux 和 macOS，需要 PATH 中可用的 `pi` 以及上述 Python 预览依赖：

```bash
npm run shoot
python3 scripts/shoot.py /path/to/repo
python3 scripts/shoot.py --cols 110 --rows 32 -o /tmp/pi-diff-view-screenshots
```

未指定仓库时，脚本会在系统临时目录创建演示仓库。它会显式禁用其他扩展并加载当前源码目录的 `index.ts`，然后通过 pty 驱动 `/diff`、校验每一帧，并通过 xterm.js 生成 `diff-viewer-*.png`。

### 发布检查

```bash
npm test
```

保持 `package.json` 与 [CHANGELOG.md](CHANGELOG.md) 中的版本一致。包更新后，Pi 会读取更新日志。

## 致谢

- 工具展示风格参考 [pi-diff](https://github.com/buddingnewinsights/pi-diff) 的 [unified view](https://github.com/buddingnewinsights/pi-diff/raw/main/media/unified.png)。
- `/diff` 的交互参考 Google Antigravity CLI 的 `/diff` 和 tig 的按键习惯。
