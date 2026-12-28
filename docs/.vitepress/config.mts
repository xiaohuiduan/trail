import { defineConfig } from 'vitepress'

export default defineConfig({
  lang: 'zh-CN',
  title: 'Trail',
  titleTemplate: ':title · Trail',
  description: 'Trail 是一套仓库内、可续接的个人 AI 编码工作流：在 harness 里用自然语言使用，让过程有记录、新会话接得上。',
  base: '/trail/',
  lastUpdated: false,
  appearance: true,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/trail/favicon.svg' }],
    ['meta', { name: 'theme-color', content: '#2f6f4e' }],
    ['meta', { name: 'author', content: 'Trail' }],
    ['meta', { name: 'color-scheme', content: 'light dark' }],
  ],
  themeConfig: {
    logo: { src: '/logo.svg', alt: 'Trail' },
    siteTitle: 'Trail',

    nav: [
      { text: '首页', link: '/' },
      { text: '上手指南', link: '/guide/', activeMatch: '^/guide/' },
      {
        text: '仓库',
        items: [
          { text: 'GitHub 仓库', link: 'https://github.com/xiaohuiduan/trail' },
          { text: 'README', link: 'https://github.com/xiaohuiduan/trail#readme' },
          { text: '问题反馈', link: 'https://github.com/xiaohuiduan/trail/issues' },
        ],
      },
    ],

    socialLinks: [{ icon: 'github', link: 'https://github.com/xiaohuiduan/trail', ariaLabel: 'Trail 的 GitHub 仓库' }],

    sidebar: {
      '/guide/': [
        {
          text: '上手指南',
          items: [
            { text: '上手指南总览', link: '/guide/' },
            { text: '安装与首次使用', link: '/guide/getting-started' },
            { text: '在 harness 里使用', link: '/guide/usage' },
            { text: '任务面板 Panel', link: '/guide/panel' },
            { text: '三档工作流', link: '/guide/tiers' },
            { text: '多会话与多工作区', link: '/guide/parallel-sessions' },
            { text: '已知限制与边界', link: '/guide/limitations' },
          ],
        },
        {
          text: '继续阅读',
          items: [
            { text: 'GitHub 仓库', link: 'https://github.com/xiaohuiduan/trail' },
            { text: '中文 README', link: 'https://github.com/xiaohuiduan/trail#readme' },
          ],
        },
      ],
    },

    docFooter: { prev: '上一篇', next: '下一篇' },
    outline: { level: [2, 3], label: '本页目录' },
    outlineTitle: '本页目录',
    returnToTopLabel: '回到顶部',
    sidebarMenuLabel: '菜单',
    darkModeSwitchLabel: '外观',
    lightModeSwitchTitle: '切换到浅色模式',
    darkModeSwitchTitle: '切换到深色模式',
    langMenuLabel: '切换语言',
    skipToContentLabel: '跳到主要内容',
    notFound: {
      title: '页面不存在',
      quote: '这个地址没有对应的页面。',
      linkText: '返回首页',
      linkLabel: '返回 Trail 首页',
    },

    search: {
      provider: 'local',
      options: {
        detailedView: true,
        translations: {
          button: { buttonText: '搜索文档', buttonAriaLabel: '搜索文档' },
          modal: {
            displayDetails: '显示详细列表',
            resetButtonTitle: '清除搜索',
            backButtonTitle: '关闭搜索',
            noResultsText: '没有找到结果',
            footer: {
              selectText: '选择',
              navigateText: '切换',
              closeText: '关闭',
            },
          },
        },
      },
    },

    footer: {
      message: '面向个人开发者的仓库内 AI 编码工作流',
      copyright: 'Trail · 内容以 GitHub 仓库的 README、skill 与配置为准',
    },
  },
})
