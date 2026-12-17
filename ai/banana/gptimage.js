const https = require('https');
const http = require('http');
const { IMAGE_DATA } = require('../../baibaiConfigs');
const path = require('path');
const fs = require('fs');

let API_KEY = '';
let PUBLIC_ENDPOINT = '';
try {
  const secretPath = path.join(__dirname, '.secret.json');
  if (fs.existsSync(secretPath)) {
    const secret = JSON.parse(fs.readFileSync(secretPath, 'utf8'));
    API_KEY = secret.apiKey || '';
    PUBLIC_ENDPOINT = secret.endpoint || '';
  }
} catch (e) {
  console.log('读取.secret.json文件失败:', e.message);
}

let PRESETS_CONFIG = null;
try {
  const presetsPath = path.join(__dirname, 'presets.json');
  if (fs.existsSync(presetsPath)) {
    PRESETS_CONFIG = JSON.parse(fs.readFileSync(presetsPath, 'utf8'));
  }
} catch (e) {
  console.log('读取presets.json文件失败:', e.message);
}

function checkPermission(from, groupid) {
  const allowedGroups = [577587780, 648050368];
  const allowedUsers = [799018865, 2408709050, 540540678];
  const fromId = parseInt(from, 10);
  const groupId = parseInt(groupid, 10);
  return allowedGroups.includes(groupId) || allowedUsers.includes(fromId);
}

function applyPresetPrompt(userPrompt) {
  if (!PRESETS_CONFIG) {
    return { prompt: userPrompt, isPreset: false };
  }

  const userPromptLower = userPrompt.toLowerCase().trim();
  for (const presetKey in PRESETS_CONFIG) {
    if (userPromptLower === presetKey.toLowerCase()) {
      return {
        prompt: PRESETS_CONFIG[presetKey],
        isPreset: true,
        presetName: presetKey
      };
    }
  }

  return { prompt: userPrompt, isPreset: false };
}

// Sunburst：-s 对应 resolution（1K/2K/4K），-r 对应 size（比例）。对不上的参数丢掉。
const GPI_RESOLUTIONS = ['1K', '2K', '4K'];
const GPI_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9', '9:21', '1:3', '3:1', '2:1', '1:2'];

function collectImageLinks(raw) {
  const links = String(raw || '').split(/[,，]/).map((item) => item.trim()).filter(Boolean);
  if (links.length === 0) return { error: '请在 -l 后面写图片链接，多张用逗号隔开' };
  for (const link of links) {
    if (!/^https?:\/\//i.test(link)) return { error: `图片链接无效: ${link}` };
  }
  return { links };
}

function takeLinkArgument(tokens, index) {
  let raw = tokens[index] || '';
  let next = index;
  if (!raw) return { error: '请在 -l 后面写图片链接，多张用逗号隔开' };
  while (/[,，]$/.test(raw.trim()) && next + 1 < tokens.length) {
    raw += tokens[++next];
  }
  const parsed = collectImageLinks(raw);
  if (parsed.error) return { error: parsed.error };
  return { links: parsed.links, next };
}

function takeGpiFlags(input) {
  const tokens = input.split(/\s+/).filter(Boolean);
  const kept = [];
  let rawSize = null;
  let rawRatio = null;
  let outputLink = false;
  const linkUrls = [];

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i].toLowerCase();
    if (token === '--output' || token === '-o') {
      outputLink = true;
      continue;
    }
    if (token === '--link' || token === '-l') {
      const parsed = takeLinkArgument(tokens, i + 1);
      if (parsed.error) return parsed;
      linkUrls.push(...parsed.links);
      i = parsed.next;
      continue;
    }
    if (token === '--size' || token === '-s') {
      rawSize = tokens[++i];
      continue;
    }
    if (token === '--ratio' || token === '-r') {
      rawRatio = tokens[++i];
      continue;
    }
    kept.push(tokens[i]);
  }

  let resolution = null;
  if (rawSize) {
    const normalized = String(rawSize).toUpperCase();
    if (GPI_RESOLUTIONS.includes(normalized)) resolution = normalized;
    else console.log(`[GPI] 忽略不支持的尺寸参数: ${rawSize}`);
  }

  let ratio = null;
  if (rawRatio) {
    const normalized = String(rawRatio).replace(/：/g, ':').toLowerCase();
    if (GPI_RATIOS.includes(normalized)) ratio = normalized;
    else console.log(`[GPI] 忽略不支持的比例参数: ${rawRatio}`);
  }

  return { text: kept.join(' ').trim(), resolution, ratio, outputLink, linkUrls };
}

function parseUserInput(content) {
  let input = content;
  let replyMessageId = null;

  const replyRegex = /\[CQ:reply,id=(-?\d+)\]/;
  const replyMatch = content.match(replyRegex);

  if (replyMatch && replyMatch[1]) {
    replyMessageId = replyMatch[1];
    const lowerContent = content.toLowerCase();
    const gpiIndex = lowerContent.indexOf('gpi');
    if (gpiIndex !== -1) {
      input = content.substring(gpiIndex);
    } else {
      input = content.replace(replyRegex, '').replace(/\[CQ:at[^\]]*\]/g, '').trim();
    }
  }

  input = input.replace(/^gpi\s*/i, '').trim();
  const flagged = takeGpiFlags(input);
  input = flagged.text;
  const resolution = flagged.resolution;
  const ratio = flagged.ratio;
  const outputLink = flagged.outputLink;
  const linkUrls = flagged.linkUrls || [];

  if (!input) {
    return {
      error: '请提供图片生成提示词\n用法: gpi [提示词] [图片URL(可选)]\n或回复图片消息: gpi [提示词]'
    };
  }

  let prompt = input;
  let imgUrl = null;

  const cqImageRegex = /\[CQ:image[^\]]*url=([^,\]]+)[^\]]*\]/g;
  const cqMatches = input.match(cqImageRegex);

  if (cqMatches && cqMatches.length > 0) {
    const urls = [];
    cqMatches.forEach((cqCode) => {
      const urlMatch = cqCode.match(/url=([^,\]]+)/);
      if (urlMatch && urlMatch[1]) {
        let url = urlMatch[1];
        url = url.replace(/&amp;/g, '&').replace(/&#44;/g, ',');
        urls.push(url);
      }
    });
    if (urls.length > 0) {
      imgUrl = urls;
      prompt = input.replace(cqImageRegex, '').trim();
    }
  } else {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const urls = input.match(urlRegex);
    if (urls && urls.length > 0) {
      prompt = input.replace(urlRegex, '').trim();
      imgUrl = urls;
    }
  }

  if (linkUrls.length > 0) {
    const current = imgUrl ? (Array.isArray(imgUrl) ? imgUrl : [imgUrl]) : [];
    imgUrl = [...linkUrls, ...current];
  }

  if (!prompt) {
    return { error: '请提供有效的图片生成提示词' };
  }

  return { prompt, imgUrl, replyMessageId, resolution, ratio, outputLink, hasGif: contentHasGifImage(content) };
}

function requestJson(options, requestBody = null, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch (error) {
          reject(new Error(`解析API响应失败: ${error.message}`));
        }
      });
    });

    req.on('error', (error) => reject(new Error(`网络请求失败: ${error.message}`)));
    req.setTimeout(timeout, () => {
      req.destroy();
      reject(new Error('请求超时'));
    });

    if (requestBody) {
      req.write(requestBody);
    }
    req.end();
  });
}

function collectImageUrlsFromObject(obj, result = []) {
  if (!obj) return result;

  if (typeof obj === 'string') {
    if (obj.startsWith('http://') || obj.startsWith('https://')) result.push(obj);
    return result;
  }

  if (Array.isArray(obj)) {
    obj.forEach((item) => collectImageUrlsFromObject(item, result));
    return result;
  }

  if (typeof obj === 'object') {
    Object.keys(obj).forEach((key) => {
      const value = obj[key];
      const lowerKey = key.toLowerCase();
      if (
        typeof value === 'string' &&
        (lowerKey.includes('url') ||
          lowerKey.includes('image') ||
          lowerKey.includes('result') ||
          lowerKey.includes('output')) &&
        (value.startsWith('http://') || value.startsWith('https://'))
      ) {
        result.push(value);
      } else {
        collectImageUrlsFromObject(value, result);
      }
    });
  }

  return result;
}

function extractImageUrlsFromAsyncResponse(response) {
  const candidates = collectImageUrlsFromObject(response, []);
  const unique = [...new Set(candidates)];
  const imageExtRegex = /\.(png|jpg|jpeg|webp|gif|bmp|avif)(\?|$)/i;
  const imageUrls = unique.filter((url) => imageExtRegex.test(url) || url.includes('image'));
  return imageUrls.length > 0 ? imageUrls : unique;
}

async function getAsyncTaskDetail(taskId, pollInterval = 3000, maxRetries = 60) {
  const options = {
    hostname: 'api.wuyinkeji.com',
    port: 443,
    path: `/api/async/detail?id=${encodeURIComponent(taskId)}`,
    method: 'GET',
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      'Authorization': API_KEY
    }
  };

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const response = await requestJson(options, null, 10000);
    const status = response && response.data ? Number(response.data.status) : NaN;

    if (response.code !== 200) throw new Error(response.msg || '查询任务结果失败');
    if (status === 2) return response;
    if (status === 3) throw new Error(response.data.message || response.msg || '图片生成失败');

    await new Promise((resolve) => setTimeout(resolve, pollInterval));
  }

  throw new Error('查询任务结果超时，已达到最大重试次数');
}

function extensionFromContentType(contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  const map = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg'
  };
  return map[type] || null;
}

function contentHasGifImage(content) {
  const tags = String(content || '').match(/\[CQ:image[^\]]*\]/gi) || [];
  if (tags.some((tag) => cqImageTagIsGif(tag))) return true;
  const urls = String(content || '').match(/https?:\/\/[^\s\]]+/g) || [];
  return urls.some((url) => extensionFromUrl(url.replace(/&amp;/g, '&')) === 'gif');
}

function cqImageTagIsGif(tag) {
  const fileMatch = tag.match(/\bfile=([^,\]]+)/i);
  const urlMatch = tag.match(/\burl=([^,\]]+)/i);
  const fileName = fileMatch ? fileMatch[1] : '';
  const url = urlMatch ? urlMatch[1].replace(/&amp;/g, '&').replace(/&#44;/g, ',') : '';
  if (/\.gif$/i.test(fileName)) return true;
  return extensionFromUrl(url) === 'gif';
}

function extensionFromUrl(imageUrl) {
  try {
    const match = new URL(imageUrl).pathname.match(/\.([a-z0-9]+)$/i);
    if (!match) return null;
    const ext = match[1].toLowerCase();
    if (ext === 'jpeg') return 'jpg';
    if (['jpg', 'png', 'gif', 'webp', 'bmp', 'avif', 'svg'].includes(ext)) return ext;
  } catch (error) {}
  return null;
}

function detectImageExtension(header, contentType, imageUrl) {
  if (header && header.length >= 3 && header[0] === 0xFF && header[1] === 0xD8 && header[2] === 0xFF) return 'jpg';
  if (header && header.length >= 4 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4E && header[3] === 0x47) return 'png';
  if (header && header.length >= 4 && header.toString('ascii', 0, 4) === 'GIF8') return 'gif';
  if (header && header.length >= 12 && header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  if (header && header.length >= 2 && header[0] === 0x42 && header[1] === 0x4D) return 'bmp';
  if (header && header.length >= 12 && header.toString('ascii', 4, 8) === 'ftyp') {
    const brand = header.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
  }
  if (header && header.length > 0) {
    const text = header.toString('utf8').trim().toLowerCase();
    if (text.startsWith('<svg') || text.startsWith('<?xml') || text.includes('<svg')) return 'svg';
  }
  return extensionFromContentType(contentType) || extensionFromUrl(imageUrl) || 'jpg';
}

function readFileHeader(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(64);
    const bytesRead = fs.readSync(fd, header, 0, 64, 0);
    return header.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
}

function saveResponseToImageFile(res, imageUrl, dir, baseName) {
  return new Promise((resolve, reject) => {
    const tempPath = path.join(dir, `${baseName}.download`);
    const fileStream = fs.createWriteStream(tempPath);
    res.pipe(fileStream);
    fileStream.on('finish', () => {
      fileStream.close((closeError) => {
        if (closeError) return reject(new Error(`文件写入失败: ${closeError.message}`));
        const stats = fs.existsSync(tempPath) ? fs.statSync(tempPath) : null;
        if (!stats || stats.size <= 0) {
          if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
          return reject(new Error('下载的文件为空'));
        }
        const ext = detectImageExtension(readFileHeader(tempPath), res.headers['content-type'], imageUrl);
        const fileName = `${baseName}.${ext}`;
        const localPath = path.join(dir, fileName);
        fs.rename(tempPath, localPath, (renameError) => {
          if (renameError) return reject(new Error(`文件写入失败: ${renameError.message}`));
          console.log(`[GPI] 下载图片格式: ${ext}`);
          resolve({ fileName, localPath });
        });
      });
    });
    fileStream.on('error', (error) => reject(new Error(`文件写入失败: ${error.message}`)));
  });
}

async function downloadImage(imageUrl, imageId, timeout = 30000) {
  const dir = path.join(IMAGE_DATA, 'gptImage2');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const protocol = imageUrl.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = protocol.get(imageUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, (res) => {
      if (res.statusCode === 302 || res.statusCode === 301) {
        const redirectUrl = res.headers.location;
        res.resume();
        if (!redirectUrl) return reject(new Error('重定向失败，无重定向地址'));
        return downloadImage(redirectUrl, imageId, timeout).then(resolve).catch(reject);
      }

      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`下载失败，HTTP状态码: ${res.statusCode}`));
      }

      saveResponseToImageFile(res, imageUrl, dir, `gptImage2_${imageId}_${Date.now()}`)
        .then((saved) => resolve(path.join('send', 'gptImage2', saved.fileName)))
        .catch(reject);
    });

    req.on('error', (error) => reject(new Error(`下载请求失败: ${error.message}`)));
    req.setTimeout(timeout, () => {
      req.destroy();
      reject(new Error(`下载超时（${Math.round(timeout / 1000)}秒）`));
    });
  });
}

function fixImageUrl(url) {
  if (url.includes('multimedia.nt.qq.com.cn')) {
    return { url, isPrivate: true };
  }
  return { url, isPrivate: false };
}

async function downloadAndHostPrivateImage(privateUrl, userId = 'unknown') {
  if (!PUBLIC_ENDPOINT) {
    throw new Error('未配置公网访问端点，请在.secret.json中添加endpoint字段');
  }

  const tempDir = path.join(__dirname, '../../public/temp_banana_images');
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });

  const baseName = `temp_${userId}_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;

  return new Promise((resolve, reject) => {
    const protocol = privateUrl.startsWith('https:') ? https : http;
    const req = protocol.get(privateUrl, (res) => {
      if (res.statusCode === 302 || res.statusCode === 301) {
        const redirectUrl = res.headers.location;
        res.resume();
        if (!redirectUrl) return reject(new Error('重定向失败，无重定向地址'));
        return downloadAndHostPrivateImage(redirectUrl, userId).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`下载失败，HTTP状态码: ${res.statusCode}`));
      }

      saveResponseToImageFile(res, privateUrl, tempDir, baseName)
        .then((saved) => resolve({
          publicUrl: `${PUBLIC_ENDPOINT}/temp_banana_images/${saved.fileName}`,
          localPath: saved.localPath
        }))
        .catch(reject);
    });

    req.on('error', (error) => reject(new Error(`下载请求失败: ${error.message}`)));
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error('下载超时（30秒）'));
    });
  });
}

function deleteTempImage(localPath) {
  try {
    if (fs.existsSync(localPath)) fs.unlinkSync(localPath);
  } catch (error) {
    console.error(`删除临时图片失败: ${error.message}`);
  }
}

function cleanupOldTempImages() {
  const tempDir = path.join(__dirname, '../../public/temp_banana_images');
  if (!fs.existsSync(tempDir)) return;

  try {
    const files = fs.readdirSync(tempDir);
    const now = Date.now();
    const oneHour = 60 * 60 * 1000;
    files.forEach((file) => {
      const filePath = path.join(tempDir, file);
      const stats = fs.statSync(filePath);
      if (now - stats.mtimeMs > oneHour) fs.unlinkSync(filePath);
    });
  } catch (error) {
    console.error(`清理临时图片目录失败: ${error.message}`);
  }
}

setInterval(cleanupOldTempImages, 30 * 60 * 1000);

async function processImageUrls(urls, userId) {
  const urlArray = Array.isArray(urls) ? urls : [urls];
  const processedUrls = [];
  const tempPaths = [];

  for (let i = 0; i < urlArray.length; i++) {
    const urlInfo = fixImageUrl(urlArray[i]);
    if (urlInfo.isPrivate) {
      const result = await downloadAndHostPrivateImage(urlInfo.url, userId);
      processedUrls.push(result.publicUrl);
      tempPaths.push(result.localPath);
    } else {
      processedUrls.push(urlInfo.url);
    }
  }

  return { processedUrls, tempPaths };
}

async function getMessageDetail(messageId, botName) {
  const { createAction } = require('../../reverseWsUtils/manager/actionManager');
  return createAction(
    {
      action: 'get_msg',
      params: { message_id: messageId }
    },
    botName
  );
}

function extractImageUrlsFromMessage(messageDetail) {
  if (!messageDetail || !messageDetail.message) return null;
  const urls = [];
  const message = messageDetail.message;

  if (Array.isArray(message)) {
    message.forEach((segment) => {
      if (segment.type === 'image' && segment.data && segment.data.url) {
        urls.push(segment.data.url.replace(/&amp;/g, '&').replace(/&#44;/g, ','));
      }
    });
  } else if (typeof message === 'string') {
    const cqImageRegex = /\[CQ:image[^\]]*url=([^,\]]+)[^\]]*\]/g;
    let match;
    while ((match = cqImageRegex.exec(message)) !== null) {
      if (match[1]) urls.push(match[1].replace(/&amp;/g, '&').replace(/&#44;/g, ','));
    }
  }

  return urls.length > 0 ? urls : null;
}

function messageDetailHasGif(messageDetail) {
  if (!messageDetail || !messageDetail.message) return false;
  const message = messageDetail.message;
  if (Array.isArray(message)) {
    return message.some((segment) => {
      if (!segment || segment.type !== 'image' || !segment.data) return false;
      const fileName = segment.data.file || '';
      const url = segment.data.url || '';
      return /\.gif$/i.test(fileName) || extensionFromUrl(url) === 'gif';
    });
  }
  if (typeof message === 'string') return contentHasGifImage(message);
  return false;
}

function sniffGif(imageUrl, redirectsLeft = 3) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const protocol = imageUrl.startsWith('https:') ? https : http;
    const req = protocol.get(imageUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0', Range: 'bytes=0-15' }
    }, (res) => {
      if ((res.statusCode === 301 || res.statusCode === 302) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        sniffGif(res.headers.location, redirectsLeft - 1).then(finish);
        return;
      }
      const contentType = String(res.headers['content-type'] || '').toLowerCase();
      const chunks = [];
      const decide = () => {
        const header = Buffer.concat(chunks);
        finish(contentType.includes('image/gif') || header.toString('ascii', 0, 4) === 'GIF8');
      };
      res.on('data', (chunk) => {
        chunks.push(chunk);
        const size = chunks.reduce((total, item) => total + item.length, 0);
        if (size >= 6) res.destroy();
      });
      res.on('end', decide);
      res.on('close', decide);
      res.on('error', decide);
    });
    req.on('error', () => finish(false));
    req.setTimeout(8000, () => {
      req.destroy();
      finish(false);
    });
  });
}

async function anyImageIsGif(urls) {
  const list = Array.isArray(urls) ? urls : (urls ? [urls] : []);
  for (const url of list) {
    const ext = extensionFromUrl(url);
    if (ext === 'gif') return true;
    if (ext) continue;
    if (await sniffGif(url)) return true;
  }
  return false;
}

async function callGPTImage2API(prompt, urls = null, imageOptions = {}) {
  if (!API_KEY) {
    throw new Error('错误：未配置API密钥，请在ai/banana/.secret.json中添加配置');
  }

  // GPT-Image-2，保留以便切回
  // const body = { prompt, size: 'auto' };
  // path: '/api/async/image_gpt'

  // GPT-Image-2.6，保留以便切回
  // path: '/api/async/image_gpt_2.6'
  // aspectRatio 为像素尺寸，例如 1152*864

  // GPT-Image-2.6 Sunburst：urls 为数组，size 是比例，resolution 是清晰度
  const body = { prompt, quality: 'max' };
  if (urls && Array.isArray(urls) && urls.length > 0) {
    body.urls = urls;
  }
  if (imageOptions.ratio) body.size = imageOptions.ratio;
  if (imageOptions.resolution) body.resolution = imageOptions.resolution;
  if (imageOptions.outputFormat) body.output_format = imageOptions.outputFormat;

  const postData = JSON.stringify(body);
  const createOptions = {
    hostname: 'api.wuyinkeji.com',
    port: 443,
    path: '/api/async/image_gpt_2.6_sunburst',
    method: 'POST',
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      'Authorization': API_KEY,
      'Content-Length': Buffer.byteLength(postData)
    }
  };

  const createResponse = await requestJson(createOptions, postData, 15000);
  if (!(createResponse.code === 200 && createResponse.data && createResponse.data.id)) {
    throw new Error(createResponse.msg || 'GPT-Image-2.6 Sunburst 提交任务失败');
  }

  const longWait = String(imageOptions.resolution || '').toUpperCase() === '4K'
    || String(imageOptions.outputFormat || '').toLowerCase() === 'gif';
  const maxRetries = longWait ? 200 : 60;
  if (longWait) console.log('[GPI] GIF 或 4K，结果等待延长到约 10 分钟');

  const detailResponse = await getAsyncTaskDetail(createResponse.data.id, 3000, maxRetries);
  const imageUrls = extractImageUrlsFromAsyncResponse(detailResponse);
  if (!imageUrls || imageUrls.length === 0) {
    throw new Error('任务已完成，但未找到可下载的图片URL');
  }

  const localPath = await downloadImage(imageUrls[0], createResponse.data.id, longWait ? 120000 : 30000);
  const message = imageOptions.outputLink
    ? `[CQ:image,file=${localPath}]\n原图：${imageUrls[0]}`
    : `[CQ:image,file=${localPath}]`;
  return message;
}

async function gptImageReply(content, from, name, groupid, callback, groupName, nickname, message_type, port, context) {
  if (!checkPermission(from, groupid)) return;

  const parseResult = parseUserInput(content);
  if (parseResult.error) {
    callback(parseResult.error);
    return;
  }

  const presetResult = applyPresetPrompt(parseResult.prompt);
  const finalPrompt = presetResult.prompt;
  let finalImgUrl = parseResult.imgUrl;
  let allTempPaths = [];

  if (finalImgUrl) {
    const result = await processImageUrls(finalImgUrl, from);
    finalImgUrl = result.processedUrls;
    allTempPaths.push(...result.tempPaths);
  }

  let outputGif = !!parseResult.hasGif;
  if (parseResult.replyMessageId && port) {
    const messageDetail = await getMessageDetail(parseResult.replyMessageId, port);
    if (messageDetailHasGif(messageDetail)) outputGif = true;
    const replyImageUrls = extractImageUrlsFromMessage(messageDetail);
    if (replyImageUrls && replyImageUrls.length > 0) {
      const result = await processImageUrls(replyImageUrls, from);
      const processedReplyUrls = result.processedUrls;
      allTempPaths.push(...result.tempPaths);
      finalImgUrl = finalImgUrl ? [...finalImgUrl, ...processedReplyUrls] : processedReplyUrls;
    } else if (!finalImgUrl) {
      callback('❌ 回复的消息中没有图片，无法生成图片。');
      return;
    }
  }
  if (!outputGif && finalImgUrl) {
    outputGif = await anyImageIsGif(finalImgUrl);
  }

  if (allTempPaths.length > 0 && context) {
    context._tempImagePaths = allTempPaths;
  }

  let statusMessage = '🎨 正在使用 GPT-Image-2.6 Sunburst';
  if (presetResult.isPreset) {
    statusMessage += `[${presetResult.presetName}]`;
  }
  if (finalImgUrl) {
    const imageCount = Array.isArray(finalImgUrl) ? finalImgUrl.length : 1;
    statusMessage += `基于 ${imageCount} 张参考图生成图片，请稍候...`;
  } else {
    statusMessage += '生成图片，请稍候...';
  }
  if (outputGif) {
    statusMessage += '（输出 GIF）';
    console.log('[GPI] 参考图含 GIF，output_format=gif');
  }
  callback(statusMessage);

  try {
    const result = await callGPTImage2API(finalPrompt, finalImgUrl, {
      resolution: parseResult.resolution,
      ratio: parseResult.ratio,
      outputFormat: outputGif ? 'gif' : null,
      outputLink: parseResult.outputLink
    });
    callback(result);
  } catch (error) {
    callback(`图片生成失败: ${error.message}`);
  } finally {
    if (context && context._tempImagePaths && context._tempImagePaths.length > 0) {
      context._tempImagePaths.forEach((tempPath) => deleteTempImage(tempPath));
      delete context._tempImagePaths;
    }
  }
}

function getGptImagePresets(callback) {
  if (!PRESETS_CONFIG || Object.keys(PRESETS_CONFIG).length === 0) {
    callback('❌ 暂无可用的预置效果');
    return;
  }

  const presetKeys = Object.keys(PRESETS_CONFIG);
  let message = `🎨 GPT-Image-2.6 Sunburst 内置词条列表\n`;
  message += `━━━━━━━━━━━━━━━━━━\n`;
  message += `共 ${presetKeys.length} 个预置效果\n\n`;
  message += presetKeys.join(' | ');
  message += `\n\n━━━━━━━━━━━━━━━━━━\n`;
  message += `使用方法：\n`;
  message += `gpi [词条名]\n`;
  message += `例如：gpi 手办化\n\n`;
  message += `查看帮助：gpi help`;
  callback(message);
}

function getGptImageSizeHelp(callback) {
  callback(`gpi 尺寸和比例

--size / -s：${GPI_RESOLUTIONS.join(' ')}，清晰度，不写默认 1K
--ratio / -r：${GPI_RATIOS.join(' ')}，画面比例，不写默认 1:1
quality 固定为 max
参考图里有 GIF 时，output_format 会设为 gif
写了列表以外的尺寸或比例会忽略
-l：用链接作参考图，多张用中英文逗号隔开
--output / -o：发送结果时附上原图链接

示例：gpi -s 4k -r 4:3 手办化`);
}

function getGptImageHelp(callback, from = null, groupid = null) {
  let helpText = `🖼️ GPT-Image-2.6 Sunburst 图片生成帮助

用法（支持 gpi 指令）：
gpi [提示词] - 根据提示词生成图片
gpi [提示词] [图片URL] - 基于参考图片和提示词生成图片
gpi [提示词] [发送图片] - 基于发送的图片和提示词生成图片
回复图片消息 + gpi [提示词] - 基于回复的图片生成新图片

查看功能：
gpi 词条 / gpi 内置 / gpi 内置词条 - 查看所有预置效果
gpi help / gpi - 查看帮助信息
gpi --help - 查看尺寸和比例

示例：
gpi 一只可爱的小猫咪
gpi 美丽的风景画 https://example.com/image.jpg
gpi 动漫风格 [发送一张图片]
[回复一张图片] gpi 转换成油画风格`;

  if (from !== null && groupid !== null) {
    if (checkPermission(from, groupid)) {
      helpText += `\n\n✅ 权限状态：您有权限使用此功能`;
    } else {
      helpText += `\n\n❌ 权限状态：您暂无权限使用此功能\n此功能仅限特定群组和用户使用`;
    }
  }

  helpText += `\n\n配置：\n请在 ai/banana/.secret.json 中配置API密钥`;
  callback(helpText);
}

module.exports = {
  gptImageReply,
  getGptImageHelp,
  getGptImageSizeHelp,
  getGptImagePresets
};
