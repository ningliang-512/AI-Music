/**
 * @name Sonic LX 自测源
 * @description 无害测试源：只返回公开示例音频与构造歌词，验证协议
 * @version 1.0.0
 * @author sonic-test
 * @homepage https://example.com
 */
const { EVENT_NAMES, request, on, send, utils } = globalThis.lx

on(EVENT_NAMES.request, async ({ source, action, info }) => {
  if (action === 'musicUrl') {
    // 走一遍 lx.request（原生转发），验证回调形状；结果不用，只返回示例音频
    await new Promise((resolve) => {
      request('https://example.com/', { method: 'get', timeout: 8000 }, (err, resp) => {
        if (!err && resp && typeof resp.statusCode === 'number') resolve()
        else resolve()
      })
    })
    return 'https://www.soundhelix.com/examples/mp3/SoundHelix-Song-1.mp3'
  }
  if (action === 'lyric' && source === 'local') {
    return { lyric: '[00:00.00]LX 自测歌词第一行\n[00:03.00]第二行 ' + utils.crypto.md5(info.musicInfo.name).slice(0, 6) }
  }
  if (action === 'pic' && source === 'local') {
    return 'https://example.com/cover.jpg'
  }
  throw new Error('action not supported: ' + action)
})

send(EVENT_NAMES.inited, {
  openDevTools: false,
  sources: {
    tx: { name: 'QQ音乐', type: 'music', actions: ['musicUrl'], qualitys: ['128k', '320k'] },
    wy: { name: '网易云', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] },
    local: { name: '本地', type: 'music', actions: ['musicUrl', 'lyric', 'pic'], qualitys: [] },
  },
})
