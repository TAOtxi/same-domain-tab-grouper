# 真实 Chrome 验收清单

本清单以「当前窗口恰好有一个匹配组」为准；窗口可以有其他不匹配的组。以下步骤不会修改扩展实现。

## 自动化复测

在仓库根目录使用 Node 22+ 运行 `node scripts/chrome-e2e.mjs`。默认使用 macOS 的 Google Chrome 或 PATH 中的 `google-chrome`；也可用 `CHROME_BIN` 指定 Chrome for Testing（需支持 CDP `Extensions.loadUnpacked`）。脚本使用临时配置、CDP 管道和本地页面，依次验证核心行为和 MV3 休眠重启。成功时输出各场景 `PASS`；若在首个页面渲染阶段退出，则未执行扩展验收。请勿禁用 Chrome 的安全沙箱来让测试通过。

## 环境与准备（手动）

1. 启动独立浏览器配置（macOS，使用新建的临时目录，不使用日常配置）：

   ```sh
   PROFILE=$(mktemp -d "${TMPDIR%/}/sdg-chrome.XXXXXXXX")
   '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
     --user-data-dir="$PROFILE" --no-first-run --no-default-browser-check
   ```

2. 通过 `chrome://version` 记录版本与配置目录。打开 `chrome://extensions`，开启「开发者模式」，加载本仓库目录中的解压扩展；查看扩展详情，检查是否有扩展错误以及是否要求注入站点的权限。
3. 在另一终端启动仅监听本机的页面服务（Python 3）：

   ```sh
   PAGES=$(mktemp -d "${TMPDIR%/}/sdg-pages.XXXXXXXX")
   printf '%s\n' '<h1>Test page</h1>' '<a href="http://127.0.0.1:8765/next.html" target="_blank" rel="noopener">New tab</a>' > "$PAGES/index.html"
   printf '%s\n' '<h1>Destination</h1>' > "$PAGES/next.html"
   python3 -m http.server 8765 --bind 127.0.0.1 --directory "$PAGES"
   ```

   A = `http://127.0.0.1:8765/index.html`，B = `http://localhost:8765/index.html`。确认 A 与 B 均能在此 Chrome 打开。两者页面内容相同，但 hostname 不同。先单独打开测试需要的组成员，等待页面加载，再在标签右键菜单中手动建组。各场景使用独立窗口或在场景之间删除此前的组和标签；在输入测试地址之前，可先确认新标签确实是未分组的。

## 场景与预期

| 场景 | 操作 | 预期 |
| --- | --- | --- |
| 快捷键先创建空白标签 | 在含有 A 组的窗口，从未分组标签用 Ctrl+T／⌘T 建新标签，输入 A | 进入 A 组 |
| 未分组页面链接开新标签 | 先保持 B 不分组，再创建 A 组；点击 B 上的 `New tab` | 新开的 `127.0.0.1` 目标进入 A 组，B 自身不动 |
| 只有一个匹配，另有非匹配或混域组 | 手动建 A 组和 B 组，从未分组标签新开 A；再把 B 组改成含 A 与 B 的混域组，重复 | 两次都进入同一个 A 组；其他组不动 |
| 两个匹配组 | 手动建两个不同颜色的 A 组，从未分组标签新开 A | 不分组 |
| 唯一组为混域组 | 把 A 与 B 一同分入一个组，再新开 A | 不分组 |
| 本窗口无组、另一窗口有 A 组 | 用 Ctrl+N／⌘N 新开无组窗口，在无组窗口新开 A | 不分组，仍在无组窗口 |
| 首次判定后不重试 | A 组存在；新标签先访问 B，待加载后在同一标签输入 A | 保持未分组 |
| 不修改启用前已有标签 | 禁用扩展；在保留 A 组时新建未分组标签并加载 B；重新启用扩展后在这个旧标签输入 A | 保持未分组 |
| 后台休眠后续判 | A 组存在；从未分组位置新开空白标签，关闭扩展 worker DevTools，等待 `chrome://extensions` 标记服务工作线程不活跃；随后在同一空白标签输入 A | 进入 A 组 |

若首个正向用例失败，可打开扩展 service worker DevTools，临时订阅 `chrome.webNavigation.onCommitted`（只记录顶层测试导航），在回调中用 `chrome.tabs.get(tabId)` 检查 `url`、`pendingUrl`、`groupId`、`pinned`、`splitViewId`、`windowId`，并记录组的窗口和打开成员。仅使用合成测试页面；调试会保持 worker 活跃，不适用于休眠场景。完成后关闭临时浏览器并停止本地服务器。
