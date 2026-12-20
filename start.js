#!/usr/bin/env node

/* eslint-disable no-console,@typescript-eslint/no-var-requires */
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');

const DEFAULT_CONFIG_FILES = [
  process.env.LUNATV_CONFIG_FILE,
  '/etc/lunatv/lunatv.env',
  path.join(__dirname, 'lunatv.env'),
].filter(Boolean);

function isListenHost(value) {
  const host = (value || '').trim();
  return (
    host === '0.0.0.0' ||
    host === '::' ||
    host === 'localhost' ||
    net.isIP(host) !== 0
  );
}

// 加载配置文件中的环境变量（已存在的环境变量优先，不会被配置文件覆盖）
function loadConfigFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;

    const content = fs.readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      const matched = line.match(
        /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/
      );
      if (!matched) continue;

      const key = matched[1];
      let value = matched[2].trim();
      if (
        value.length >= 2 &&
        ((value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'")))
      ) {
        value = value.slice(1, -1);
      }

      // 交互式 shell 通常会把 HOSTNAME 导出为机器名，
      // 这种情况允许配置文件中的监听地址覆盖它
      const canOverride =
        process.env[key] === undefined ||
        (key === 'HOSTNAME' && !isListenHost(process.env[key]));

      if (canOverride) {
        process.env[key] = value;
      }
    }

    console.log(`Loaded config file: ${filePath}`);
    return true;
  } catch (error) {
    console.warn(
      `Failed to load config file ${filePath}:`,
      error && error.message ? error.message : error
    );
    return false;
  }
}

for (const configFile of DEFAULT_CONFIG_FILES) {
  loadConfigFile(configFile);
}

process.env.NODE_ENV = process.env.NODE_ENV || 'production';
process.env.PORT = process.env.PORT || '3000';

// 统一以应用目录作为工作目录，保证相对路径与 node_modules 解析稳定
process.chdir(__dirname);

// 决定监听地址。注意：许多 shell 会把 HOSTNAME 导出为机器名，
// 因此只有 IP 地址（或 0.0.0.0 / :: / localhost）才会被采用。
function resolveBindHost() {
  const candidates = [
    process.env.LUNATV_HOST,
    process.env.HOST,
    process.env.HOSTNAME,
  ];
  for (const candidate of candidates) {
    const host = (candidate || '').trim();
    if (!host) continue;
    if (host === '0.0.0.0' || host === '::' || net.isIP(host)) {
      return host;
    }
    if (host === 'localhost') {
      return '127.0.0.1';
    }
  }
  return '0.0.0.0';
}

const bindHost = resolveBindHost();
// Next.js standalone server 通过 HOSTNAME 决定监听地址
process.env.HOSTNAME = bindHost;

function formatUrlHost(host) {
  if (host === '0.0.0.0') return '127.0.0.1';
  if (host === '::') return '[::1]';
  return host.includes(':') ? `[${host}]` : host;
}

const port = process.env.PORT || '3000';
const urlHost = formatUrlHost(bindHost);

// 调用 generate-manifest.js 生成 manifest.json
function generateManifest() {
  console.log('Generating manifest.json...');

  try {
    const generateManifestScript = path.join(
      __dirname,
      'scripts',
      'generate-manifest.js'
    );
    require(generateManifestScript);
  } catch (error) {
    // 只读部署时 public 目录可能不可写，构建产物中已包含 manifest.json
    console.warn(
      '⚠️ Failed to generate manifest.json, continue with existing file:',
      error && error.message ? error.message : error
    );
  }
}

generateManifest();

// 直接在当前进程中启动 standalone Server（`server.js`）
require('./server.js');

// 每 1 秒轮询一次，直到请求成功
const TARGET_URL = `http://${urlHost}:${port}/login`;

const intervalId = setInterval(() => {
  console.log(`Fetching ${TARGET_URL} ...`);

  const req = http.get(TARGET_URL, (res) => {
    // 当返回 2xx 状态码时认为成功，然后停止轮询
    if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
      console.log('Server is up, stop polling.');
      clearInterval(intervalId);

      setTimeout(() => {
        // 服务器启动后，立即执行一次 cron 任务
        executeCronJob();
      }, 3000);

      // 然后设置每小时执行一次 cron 任务
      setInterval(() => {
        executeCronJob();
      }, 60 * 60 * 1000); // 每小时执行一次
    }
  });

  req.on('error', () => {
    // 服务尚未就绪，下一轮继续探测
  });

  req.setTimeout(2000, () => {
    req.destroy();
  });
}, 1000);

// 执行 cron 任务的函数
function executeCronJob() {
  const cronUrl = `http://${urlHost}:${port}/api/cron`;

  console.log(`Executing cron job: ${cronUrl}`);

  const req = http.get(cronUrl, (res) => {
    let data = '';

    res.on('data', (chunk) => {
      data += chunk;
    });

    res.on('end', () => {
      if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
        console.log('Cron job executed successfully:', data);
      } else {
        console.error('Cron job failed:', res.statusCode, data);
      }
    });
  });

  req.on('error', (err) => {
    console.error('Error executing cron job:', err);
  });

  req.setTimeout(30000, () => {
    console.error('Cron job timeout');
    req.destroy();
  });
}
