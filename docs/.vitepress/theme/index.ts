import { h } from 'vue'
import DefaultTheme from 'vitepress/theme'
import './custom.css'
import TrailPath from './TrailPath.vue'
import BackToTop from './BackToTop.vue'

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'home-hero-info-after': () =>
        h(TrailPath, null, {
          default: () => '从一页 brief 开始，走到带证据的检查和可回看的 journal。',
        }),
      'layout-bottom': () => h(BackToTop),
    })
  },
}
