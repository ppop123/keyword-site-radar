// 只读词面和词库说明，不改原方向，也不用热度推断相关性。
globalThis.WordCreative = (() => {
  const imageModel = /\b(?:midjourney|stable diffusion|sdxl|dall e|seedream|ideogram|nano banana|flux[. ]\d|(?:gpt|moss|h3|qwen|muse|mai) images?\d*|adobe firefly)\b|文心一格/;
  const videoModel = /\b(?:seedance|happy ?wan|kling|vidu|pixverse|google veo|veo (?:ai|google|\d)|sora (?:ai|\d)|openai sora|runway (?:ai|gen)|muse(?: \d+)? video\d*|magi ?2|wan 2[.,]\d)\b|可灵/;
  const mixedTool = /\b(?:higgsfield|everygen|google flow|krea ai)\b|^@?krea$|即梦/;
  const imageTerm = /\b(?:images?|photos?|fotos?|imagen|imágenes|pictures?|pics?|portraits?|headshots?|illustrations?|stickers?|logos?|posters?|drawings?|comic books?|background remover|wallpapers?|avatars?|thumbnails?|coloring pages?|tattoos?|art)\b|图片|图像|照片|绘画|画图|生图|修图|扩图|抠图|海报|插画|画像|头像|壁纸/;
  const videoTerm = /\b(?:videos?|vídeos?|animation|capcut|lip ?sync|head ?bop|talking photo|anime fights?)\b|视频|动画|短片|对口型|动起来/;
  const prompt = /\bprompts?\b|提示词|咒语/;
  const edit = /\b(?:edit(?:ors?|ing)?|enhanc\w*|upscal\w*|inpaint\w*|outpaint\w*|expand|remake|face swap|filter|replace|remove background|background remover|restore|retouch)\b|编辑|修图|扩图|抠图|去背景|换脸|修复|滤镜|剪辑/;
  const create = /\b(?:generat(?:e|ors?|ion)|make|maker|create|creator|animate|template|(?:video|photo|image) effects?|head ?bop|lip ?sync|talking photo|generador|gerador)\b|生成|制作|生图|生视频|特效|模板|对口型|动起来/;
  const workflow = /\b(?:api|mcp|comfyui|workflow|hugging ?face|lora|github|open source|local|install|weights)\b|接口|工作流|部署|开源|权重/;
  const access = /\b(?:free|price|pricing|cost|credits?|trial|unlimited|login|subscription|plans?|waitlist|how to use|use)\b|免费|价格|多少钱|额度|登录|收费|怎么用/;
  const unrelated = /\b(?:downloaders?|watch|streaming|calls?|chat|games?|detector|detection|summari\w*|recognition|transcrib\w*|compress|resizer|printer|puzzle|disc image|art frame|to (?:3d|text|audio|gif|pdf|mp3))\b|视频(?:通话|聊天|游戏|转文字)|(?:图片|图像)(?:识别|压缩|转文字)|检测|鉴别|下载器/;

  function describedMedia(d) {
    // “上传图片生成视频”中的图片是素材。“提供图片和视频生成”则有两种输出。
    const output = d.replace(/(?:图像|照片|图片)(?=(?:生成|合成|转为|变成|转换为)[^，。；]{0,7}(?:视频|短片|动画|3D|世界))/gi,'');
    const image = /(?:图像|照片|图片|漫画|肖像|插画|贴纸|梗图|表情包)(?:生成|编辑|提示词|增强|放大|修复|模型|滤镜|合成)|(?:生成|制作|编辑|增强|修复|合成)[^，。；]{0,9}(?:图像|照片|图片|漫画|肖像|梗图|表情包|合照)|生成贴纸|扩展图片|文生图|图生图|照片转换为.{0,8}风格/.test(output);
    const video = /(?:视频|动画|短片)(?:生成|制作|创作|编辑|提示词|模板|特效|剪辑|模型|重制|增强|修复|效果|趋势|功能)|(?:生成|制作|编辑|合成|变成|转换为|转为)[^，。；]{0,7}(?:视频|动画|短片)|[文图]生视频/.test(output);
    const pair = /(?:图像|图片|照片)[、和或及与\/]视频|视频[、和或及与\/](?:图像|图片|照片)/.test(output)
      && (image || video || /视频[和、]音[频乐]生成/.test(output));
    return {image:image || pair, video:video || pair};
  }

  function classify(w) {
    const kw = String(w?.kw || '').normalize('NFKC').toLowerCase().replace(/[-_]+/g,' ')
      .replace(/\s+/g,' ').trim().replace(/\b(?:chat gpt|gpt chat)\b/g,'chatgpt');
    const d = String(w?.desc || '').replace(/\s+/g,'');
    if (!kw || unrelated.test(kw) ||
        /^(?:(?:local|create) ai|ai (?:maker|tool|generator)|free tool|clipping)$/.test(kw) ||
        /编程大模型|个人AI代理|内容检测工具|视频聊天|视频通话|编码、视觉设计|世界模型|3D模型生成|生成3D|租赁服务|网红角色|引发争议/.test(d)) return null;

    // “工具名 + 下载”可以从说明识别用途，明确下载图片或视频的词仍排除。
    const download = /\bdownloads?\b|下载/.test(kw);
    if (download) {
      const explicitTool = /\b(?:editors?|generators?|(?:video|photo|image) maker|software)\b|编辑器|生成器|软件/.test(kw);
      const describedTool = /编辑器|生成器|(?:创作|生成|编辑)(?:工具|软件)/.test(d);
      if (!explicitTool && (!describedTool || imageTerm.test(kw) || videoTerm.test(kw))) return null;
    }

    const toVideo = /\b(?:image|photo|text|reference|video) (?:to|2) (?:talking )?video\b|\b(?:i2v|t2v|(?:img|image|text)2video)\b|[图文][生转]视频|(?:图片|图像|照片)(?:生成|转)视频|动起来|\b(?:talking photo|animate (?:a )?(?:image|photo))\b/.test(kw);
    const toImage = /\b(?:image|photo|text|video) (?:to|2) image\b|\b(?:i2i|t2i|img2img|text to art)\b|[图文]生图|视频(?:生成|转)图片/.test(kw);
    const namedImage = imageModel.test(kw);
    const namedVideo = videoModel.test(kw) && !/glöckchen|estadio/.test(kw);
    const mixed = mixedTool.test(kw);
    const named = namedImage || namedVideo || mixed;
    const hasPrompt = prompt.test(kw), hasEdit = edit.test(kw), hasCreate = create.test(kw) || toVideo || toImage;
    const style = (named && /\b(?:anime|isekai|gta ?6|style|mangaka)\b/.test(kw)) ||
      /\bai (?:couple dance|anime fight|dance|hug|kiss) video\b/.test(kw);
    const task = hasPrompt || hasEdit || hasCreate || style;
    const explicit = task || named || /\b(?:ai|ia|chatgpt|gemini|model)\b/.test(kw);
    let image = explicit && imageTerm.test(kw), video = explicit && videoTerm.test(kw);
    if (video && /\bavatar\b/.test(kw) && !/\b(?:image|photo|picture)\b/.test(kw)) image = false;
    let inferred = false;
    if (toVideo || toImage) {
      image = toImage;
      video = toVideo;
    } else if (!image && !video) {
      image = namedImage;
      video = namedVideo;
      if (!image && !video) {
        const source = describedMedia(d);
        inferred = source.image || source.video;
        image = inferred ? source.image : mixed;
        video = inferred ? source.video : mixed;
      }
    }
    if (!image && !video) return null;

    const ambiguous = /可能指|可能与|也可指|也可能|也有同名|看不出|同时也有|或AI女友|制作游戏/.test(d)
      || (!named && !task && !/生成|创作|合成|编辑|增强|剪辑|修复|换脸|提示词|模型|制作|特效|滤镜/.test(d));
    const level = ambiguous ? 'possible' : task && !download ? 'direct' : 'related';
    let intent = 'other';
    if (download) intent = 'access';
    else if (hasPrompt) intent = 'prompt';
    else if (workflow.test(kw)) intent = 'workflow';
    else if (hasEdit) intent = 'edit';
    else if (hasCreate || style) intent = 'create';
    else if (access.test(kw)) intent = 'access';
    else if (named) intent = 'model';
    else if (/编辑工具|编辑器|增强工具|剪辑|修复|换脸|照片与.{0,8}合成/.test(d)) intent = 'edit';
    else if (/提示词(?:平台|网站|合集)/.test(d)) intent = 'prompt';
    else if (/模型|平台|生成工具|生成器/.test(d)) intent = 'model';
    else if (/提示词/.test(d)) intent = 'prompt';
    else if (/编辑软件|视频编辑|图片编辑/.test(d) && !/生成/.test(d)) intent = 'edit';
    else if (/生成|制作|特效|模板|合成/.test(d)) intent = 'create';

    const media = image && video ? '图片和视频' : image ? '图片' : '视频';
    let reason = '词中提到' + media + '模型或工具';
    if (intent === 'workflow') {
      reason = /\bapi\b|接口/.test(kw) ? '接入' + media + '模型 API' : '找' + media + '工具的部署或工作流';
    } else if (intent === 'access') {
      reason = download ? '找' + media + '工具的下载入口'
        : /\bfree\b|免费/.test(kw) ? '查' + media + '工具能否免费用' : '查' + media + '工具的费用或使用条件';
    } else if (hasPrompt) {
      reason = '找' + media + '提示词';
    } else if (hasEdit) {
      reason = /filter|滤镜/.test(kw) ? '给' + media + '加滤镜' : '找' + media + '编辑方法或工具';
    } else if (intent === 'create') {
      reason = '找' + media + '生成方法或工具';
      if (toVideo && /\b(?:photo|image)\b|图生视频|动起来|图片|图像|照片/.test(kw)) reason = '把静态图片做成视频';
      else if (style) reason = '生成特定风格或场景的' + media;
      else if (/template|模板/.test(kw)) reason = '找可套用的' + media + '模板';
      else if (/effect|特效|head ?bop/.test(kw)) reason = '制作' + media + '特效';
    } else if ((inferred || !named) && d) {
      const action = /视频剪辑/.test(d) ? '剪辑' : /合成/.test(d) ? '合成' : intent === 'edit' ? '编辑'
        : intent === 'prompt' ? '提示词' : /生成|生图/.test(d) ? '生成' : '编辑或创作';
      reason = '说明提到' + media + action;
    }
    if (ambiguous) reason = d && /生成|创作|合成|编辑|模型|制作/.test(d)
      ? '词义不唯一，' + reason : '可能涉及' + media + '，创作意图待确认';
    return {image, video, level, intent, reason};
  }
  return {classify};
})();
if (typeof module !== 'undefined') module.exports = globalThis.WordCreative;
