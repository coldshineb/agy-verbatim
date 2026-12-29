<p align="center">
  <img src="assets/logo.svg" width="96" height="96" alt="Verbatim Lock" />
</p>

<h1 align="center">agy-verbatim</h1>

<p align="center">
  <strong>Verbatim Lock（原声听写锁定）</strong> — 保留 Antigravity 内置语音听写的实时原文，停止录音后不被自动总结或改写。
</p>

---

## 功能简介

Antigravity 内置麦克风听写在停止录音后会自动结合上下文进行改写与总结，容易丢失细节。**Verbatim Lock** 通过轻量 sidecar 在不改动宿主程序的前提下，直接保留录音过程中的原始识别文字：

- **复用内置麦克风**：直接点击输入框自带的录音按钮即可，无需额外窗口、浏览器授权或第三方 API Key。
- **实时原声锁定**：录音期间记录当前实时文本，停止后阻止总结改写覆盖，并保持文本为可直接编辑和发送的普通文本。
- **自由切换模式**：输入框麦克风旁提供「原声 / 总结」切换按钮，可按段落自由切换，多段连录互不影响。
- **侧边栏控制面板**：提供连接状态显示、默认启动模式设置、与输入框双向同步的模式开关、以及本次会话的拦截记录与字数统计。
- **跨平台零依赖**：仅使用 Node.js 内置模块，运行于 Antigravity 自带 sidecar 运行时，支持 **macOS / Windows / Linux**。

## 安装方法

将仓库克隆到 Antigravity 的全局插件目录：

- **macOS / Linux**
  ```bash
  git clone https://github.com/coldshineb/agy-verbatim.git ~/.gemini/config/plugins/agy-verbatim
  ```
- **Windows (PowerShell)**
  ```powershell
  git clone https://github.com/coldshineb/agy-verbatim.git "$env:USERPROFILE\.gemini\config\plugins\agy-verbatim"
  ```

安装后：

1. 使用开启了远程调试端口（`--remote-debugging-port`）的方式启动 Antigravity（例如通过 `agy-powertools` 的快捷方式启动）。
2. 在 **Customizations / Plugins** 页面启用 **Verbatim Lock（原声听写锁定）**。

## 目录结构

```text
agy-verbatim/
├── assets/logo.svg
├── plugin.json
└── sidecars/mic/
    ├── main.mjs
    ├── renderer-inject.js
    ├── sidecar.json
    └── ui.html
```
