// Does this Firefox build decode H.264/AAC MP4 at all? (control, no lv-s3 involved) NODE_PATH=<playwright dir> node codec_probe.cjs firefox|chromium
const { chromium, firefox } = require('playwright');
(async () => {
  const type = process.argv[2] === 'firefox' ? firefox : chromium;
  const b = await type.launch({ headless: true, args: process.argv[2] === 'chromium' ? ['--no-sandbox'] : [] });
  const p = await b.newPage();
  await p.setContent('<video id=v></video>');
  const r = await p.evaluate(() => {
    const v = document.getElementById('v');
    const t = (m) => v.canPlayType(m) || 'no';
    return {
      'mp4 avc1+mp4a (H.264/AAC)': t('video/mp4; codecs="avc1.42E01E, mp4a.40.2"'),
      'webm vp9+opus': t('video/webm; codecs="vp9, opus"'),
      'webm vp8+vorbis': t('video/webm; codecs="vp8, vorbis"'),
    };
  });
  console.log(process.argv[2], b.version(), JSON.stringify(r));
  await b.close();
})();
