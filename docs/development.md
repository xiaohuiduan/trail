---
title: 站点与仓库开发说明
description: 维护 Trail 仓库与本站点时使用的开发、自检、构建与预览命令；不属于日常使用指南。
---

# 站点与仓库开发说明

> 本页面向维护 Trail 仓库与介绍站的人，不加入用户主导航；其中的命令不属于日常使用步骤。日常使用请回到[上手指南](./guide/)。

## 仓库开发与测试

```bash
npm test                         # Node 内置测试（无第三方依赖）
node .trail/trail.mjs doctor     # 自检受管文件与运行环境
node .trail/trail.mjs --help     # CLI 帮助
node install.mjs --target .      # 在仓库根刷新自举 manifest
```

想在仓库里使用开发版全局 `trail`，可在仓库根运行 `npm link`；撤销用 `npm unlink -g @trail-workflow/trail`，或直接用 `node .trail/trail.mjs <命令>`。

## 介绍站的构建与预览

站点源码在 `docs/`，使用 VitePress `1.6.4`，依赖独立放在 `docs/package.json`（`devDependencies`）与 `docs/package-lock.json`，不进入根 `package.json` 的依赖，也不影响 Trail CLI 的零运行时依赖与 Node ≥ 18.17 要求。构建站点建议使用较新的 Node（Pages 工作流固定 Node 24）。

```bash
npm ci --prefix docs             # 或首次用 npm install --prefix docs
npm run docs:build               # 构建到 docs/.vitepress/dist
npm run docs:preview             # 本地预览，默认 http://localhost:4173/trail/
```

- 站点的 `base` 是 `/trail/`，对应 GitHub Pages 项目子路径；本地预览也一样带 `/trail/` 前缀。
- `docs/.vitepress/dist` 与 `docs/node_modules` 是本地忽略产物，不进入提交。
- 预览运行期间重新构建后，需要先停掉预览再启动，否则搜索弹层等懒加载资源可能仍指向旧的哈希文件。
- 根 `docs:preview` 不透传自定义端口参数；需要换端口时直接到 `docs/` 用其脚本传参。

## GitHub Pages

- 工作流在 `.github/workflows/pages.yml`：`main` 分支 push 或手动触发时，使用 `docs/package-lock.json` 安装、构建 `docs/.vitepress/dist` 并部署；权限为 `contents: read`、`pages: write`、`id-token: write`，并发组为 `pages` 且不取消进行中的部署。
- 第一次上线需在仓库 Settings → Pages 选择 GitHub Actions，再推送 `main` 或手动触发工作流。远端部署与 GitHub Actions 实跑未在本地验证。

## 本页依据

- `README.md`：「开发」「多会话与多工作区并行」
- `package.json`、`docs/package.json`、`docs/package-lock.json`、`.github/workflows/pages.yml`
