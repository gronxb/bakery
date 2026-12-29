export default {
  renderer: 'react',
  prefetch: false,
  app: {
    name: 'Bakery App',
    appId: 'dev.bakery.preview',
    icon: 'assets/icon.png',
    desktop: { window: { titleBar: 'overlay' } },
    mac: { icon: './assets/icon.icns' },
    windows: { icon: './assets/icon.ico' },
  },
  fonts: ['geist', 'geist-mono'],
  targets: ['mac', 'ios', 'windows'],
}
