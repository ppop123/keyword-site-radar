const {test} = require('node:test');
const assert = require('node:assert/strict');
const {classify} = require('../extension/word-creative.js');
const seed = new Map(require('../extension/seed/webcafe.json').items.map(w => [w.kw, w]));

function check(input, fields) {
  const word = typeof input === 'string' ? seed.get(input) : input;
  assert.ok(word, 'missing fixture ' + input);
  const result = classify(Object.freeze({...word}));
  assert.ok(result, word.kw);
  assert.match(result.reason, /[\u4e00-\u9fff]/);
  for (const [key, value] of Object.entries(fields)) assert.equal(result[key], value, word.kw + ' ' + key);
}
const image = {image:true, video:false};
const video = {image:false, video:true};
const both = {image:true, video:true};

test('explicit output rather than source media determines the topic', () => {
  for (const word of ['image to video', 'free video generator', 'seedance 2.6 image to video',
    {kw:'图生视频'}, {kw:'Text-to-Video Generator'}, {kw:'AI 让照片动起来'}]) {
    check(word, {...video, level:'direct', intent:'create'});
  }
  for (const word of ['ai image generator', 'image to image', 'ai comic book generator', {kw:'文生图'}]) {
    check(word, {...image, level:'direct', intent:'create'});
  }
  check('ai video to image', image);
  check({kw:'Kling image to video prompt'}, {...video, level:'direct', intent:'prompt'});
  check({kw:'Higgsfield 视频生成'}, {...video, level:'direct', intent:'create'});
  check({kw:'AI 图片生成视频'}, video);
  check('shots ai photo and video maker', {...both, intent:'create'});
});

test('specific effects, edits and prompts include creative queries outside the AI category', () => {
  for (const word of ['black and white chatgpt prompt', 'prompt para fotos profissionais no chatgpt',
    'gta 6 prompt chatgpt', 'chat gpt prompt for image editing', {kw:'AI 绘画提示词'}]) {
    check(word, {...image, level:'direct', intent:'prompt'});
  }
  check('sheru bhai ai prompt', {...video, intent:'prompt'});
  check('prompt gta 6 gemini', {...image, intent:'prompt'});
  check('gta 6 ai prompt', {...both, intent:'prompt'});
  check('gta 6 filter', {...image, level:'direct', intent:'edit'});
  check('photo editor ai', {...image, intent:'edit'});
  check('picsart ai expand', {...image, intent:'edit'});
  check('ai headbop', video);
  check('ai anime fight generator', video);
  check('fuzana hotel lobby ai', video);
  check('sheru bhai photo image', image);
  check('sheru bhai ai photo', {...image, intent:'edit'});
  assert.match(classify(seed.get('sheru bhai ai photo')).reason, /合成/);
  check('ai couple dance video', {...video, intent:'create'});
  check('ai camera orbit video effect', {...video, intent:'create'});
  check('capcut template diwali trend', video);
  check('kling 4.5 anime', {...video, level:'direct'});
});

test('models, tools, access and workflows stay distinct from explicit generation tasks', () => {
  check('moss-image', {...image, level:'related', intent:'model'});
  check('everygen ai', {...both, level:'related'});
  check('artcraft', both);
  check('flyne ai', both);
  check('pika h3', video);
  check('h3 minimax', both);
  check('higgsfield', both);
  check({kw:'Higgsfield'}, both);
  check({kw:'可灵 AI 视频价格'}, {...video, intent:'access'});
  check({kw:'Runway Gen-3'}, video);
  check('endless clip ai', video);
  check('ezimage ai', {...image, intent:'edit'});
  assert.match(classify(seed.get('ezimage ai')).reason, /说明.+图片编辑/);
  assert.match(classify(seed.get('veo')).reason, /词义不唯一.+视频生成/);
  check('is kling 4.5 free', {...video, level:'related', intent:'access'});
  assert.match(classify(seed.get('is kling 4.5 free')).reason, /免费/);
  check('happywan pricing', {...video, intent:'access'});
  check('moss image comfyui workflow', {...image, intent:'workflow'});
  check('muse video 2 api', {...video, intent:'workflow'});
  assert.match(classify(seed.get('muse video 2 api')).reason, /API/);
  check('veo', {...video, level:'possible'});
  check({kw:'AI video'}, {...video, level:'possible'});
  check({kw:'video',desc:'Google AI 视频生成平台'}, {...video, level:'related'});
  check({kw:'video',desc:'Google AI 视频生成平台',dir:'游戏',gpts:300}, {...video, level:'related'});
  check({kw:'Kling 2.1 image to video API'}, {...video, intent:'workflow'});
  check({kw:'stable diffusion prompts'}, {...image, intent:'prompt'});
  check({kw:'AI 视频剪辑'}, {...video, intent:'edit'});
  check({kw:'AI photo to talking video'}, video);
  check({kw:'ＳＥＥＤＡＮＣＥ 2.5'}, {...video, level:'related', intent:'model'});
  check({kw:'Midjourney price'}, {...image, intent:'access'});
});

test('do not promote games, watching, downloaders, file converters, chat or generic multimodal capabilities', () => {
  for (const kw of ['gta 6', 'anime pixel legends codes', 'firefly wedding anime', 'prime video',
    'sheru bhai video', 'instagram video download', 'video to audio', 'compress image',
    'disc image studio', 'meshy 7.5 image to 3d', 'meshy', 'muse', 'ai or not',
    'ai generator', 'ai maker', 'ai prompt', 'chatgpt prompt', 'inkling-2-mini',
    'emma ai video call', 'kling glöckchen klingelingeling', 'te veo filmaffinity',
    'mistral multimodal embed', 'gpt astra', 'clipping', 'content rewards', 'vyro',
    'mystical cavern', 'mini tin 30 ans pokemon', 'my photo slide puzzle', 'estadio vidu',
    'crowded runway airport jam', 'ai sticker printer for kids', 'gemini genie 4', 'hi3dv1',
    'cancelled mass effect 5 video', 'free tool', 'ai 3d', 'krea kasse', 'artcraft excel',
    'artcraft creator targets microsoft office', 'higgsfield gpu harness']) {
    assert.ok(seed.has(kw), kw);
    assert.equal(classify(seed.get(kw)), null, kw);
  }
  for (const kw of ['ai video detector', 'AI video to text', 'video games', 'video game generator',
    'ai image recognition', 'AI 视频通话', 'AI 图片识别', 'AI video summarizer', '']) {
    assert.equal(classify({kw}), null, kw);
  }
});

test('常见的生图、图转视频和艺术生成词，即使说明缺失也能判别',()=>{
  for (const kw of ['qr code ai art generator','ai art generator','text to art','AI avatar generator','ai wallpaper maker','ai thumbnail generator','ai tattoo generator','ai coloring page generator','img2img','文生图','AI头像生成器']) {
    check({kw},{...image,level:'direct',intent:'create'});
  }
  for (const kw of ['img2video','image2video','AI图转视频','照片转视频','ai video generator']) check({kw},{...video,level:'direct',intent:'create'});
  for (const kw of ['art history','switchbot ai art frame 2','wallpaper download','tattoo meaning','avatar the last airbender']) assert.equal(classify({kw}),null);
});

test('说明补足用途时仍区分原词的明确程度',()=>{
  check('chatgpt images',{...image,level:'related',intent:'create'});
  check('meme ai',{intent:'create'});
  check('photocraft software',{intent:'edit'});
  check('ai girls',{level:'possible'});
  check('anime couple avatar maker',{...image,level:'possible'});
  check('ai avatar emma',{level:'possible'});
  check({kw:'ai avatar video generator'},{...video,level:'direct',intent:'create'});
  check({kw:'text to video ai'},{...video,level:'direct',intent:'create'});
});

test('ChatGPT 词序、创作工具下载和复数形式不被普通聊天或素材下载误伤', () => {
  check('gpt chat image', {...image, level:'related', intent:'create'});
  check('image chat gpt', {...image, level:'related', intent:'create'});
  check('photocraft download', {...image, level:'related', intent:'access'});
  assert.match(classify(seed.get('photocraft download')).reason, /下载/);
  check({kw:'video editors'}, {...video, level:'direct', intent:'edit'});
  check({kw:'image generators'}, {...image, level:'direct', intent:'create'});
  check({kw:'AI video editor download'}, {...video, level:'related', intent:'access'});
  check({kw:'AI 图片编辑器下载'}, {...image, level:'related', intent:'access'});
  for (const kw of ['gpt chat free', 'emma ai chat', 'jimeng downloader', 'download youtube video',
    'instagram video download without water maker']) {
    assert.ok(seed.has(kw), kw);
    assert.equal(classify(seed.get(kw)), null, kw);
  }
  for (const kw of ['AI video chat', 'AI image chat', 'AI video download', 'download AI images',
    'Kling 视频下载', 'Kling video downloader', 'ChatGPT image download', 'AI 图片下载']) {
    assert.equal(classify({kw}), null, kw);
  }
  assert.equal(classify({kw:'Kling video download', desc:'Kling 是一个 AI 视频生成工具。'}), null);
});
