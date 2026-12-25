/**
 * ⚠️ 第一行**必须**是 dev-mock 的安装：`redesign/shell-common.tsx:37` 在模块求值期就读
 * `window.deva.platform`，晚于它就抛 TypeError（报错位置还会指向 shell-common，误导排查）。
 * 详见 `dev-mock/install.ts` 顶部注释。不要「整理 import 顺序」把它挪到后面。
 */
import './dev-mock/install'
import React from 'react'
import ReactDOM from 'react-dom/client'
import './styles/tokens.css'
import './styles/app.css'
import { installLogBridge } from './log-bridge'
import { App } from './App'
import { ThemeProvider } from './theme/ThemeContext'
import { I18nProvider } from './i18n/i18n'
import { DialogProvider } from './components/DialogProvider'
import { ToastProvider } from './components/ToastProvider'
import { ModelsProvider } from './store/models'
import { ExtensionsProvider } from './store/extensions'
import { WorkspaceProvider } from './store/workspace'
import { WorktreeProvider } from './store/worktree'
import { ChatProvider } from './store/chat'
import { TasksProvider } from './store/tasks'
import { ProfileProvider } from './store/profile'
import { applyChatFontSize, readChatFontSize } from './theme/chatFontSize'

// 文字大小须在首帧前生效，否则长对话会先按标准字号排一遍再跳
applyChatFontSize(readChatFontSize())
// 渲染层未捕获异常回传主进程日志（#196）：装在首帧渲染之前，启动期的错也能落盘。
installLogBridge()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <I18nProvider>
        <DialogProvider>
          <ToastProvider>
            <ModelsProvider>
              <ExtensionsProvider>
                <WorkspaceProvider>
                  <WorktreeProvider>
                    <ChatProvider>
                      <TasksProvider>
                        <ProfileProvider>
                          <App />
                        </ProfileProvider>
                      </TasksProvider>
                    </ChatProvider>
                  </WorktreeProvider>
                </WorkspaceProvider>
              </ExtensionsProvider>
            </ModelsProvider>
          </ToastProvider>
        </DialogProvider>
      </I18nProvider>
    </ThemeProvider>
  </React.StrictMode>
)
