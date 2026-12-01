import { spawn } from 'node:child_process';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { problem } from '../../core/errors.mjs';

const tooLarge = () => problem(502, '供应商返回的模型列表超过 2 MB，请联系服务管理员。');

function runCurl(args, input, signal, limit) {
  const binary = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : '/usr/bin/curl';
  return new Promise((resolve, reject) => {
    // Do not inherit proxy, tracing, TLS key log or executable search-path settings.
    const child = spawn(binary, args, {
      signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, env: {},
    });
    const chunks = [];
    let bytes = 0;
    child.stdout.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > limit) child.kill('SIGKILL');
      else chunks.push(chunk);
    });
    child.once('error', reject);
    child.once('close', code => {
      if (bytes > limit) return reject(tooLarge());
      if (code === 28) return reject(problem(504, '读取模型列表超时，请点「重新读取列表」重试。', 'CATALOG_TEMPORARY'));
      if (code !== 0 && code !== 63) return reject(new Error('目录连接失败。'));
      resolve({ bytes: Buffer.concat(chunks), oversized: code === 63 });
    });
    // A process that failed to start or timed out may already have closed its input.
    child.stdin.on('error', err => { if (err.code !== 'EPIPE') reject(err); });
    child.stdin.end(input);
  });
}

export function catalogFetcher(baseUrl, env, maxBytes, curl = runCurl) {
  const origin = new URL(baseUrl).origin;
  const configured = env?.STUDIO_CATALOG_ROUTE_ORIGIN?.replace(/\/$/, '');
  const device = env?.STUDIO_CATALOG_ROUTE_INTERFACE, resolver = env?.STUDIO_CATALOG_DOH_URL;
  if (!origin.startsWith('https://') || origin !== configured || !device || !resolver) return fetch;

  let address;
  return async (url, { headers, signal }) => {
    const target = new URL(url), doh = new URL(resolver);
    if (target.origin !== origin || target.username || target.password ||
        doh.protocol !== 'https:' || doh.username || doh.password || doh.search || doh.hash ||
        !/^[\w.:-]{1,64}$/.test(device)) throw problem(502, '模型目录专用网络配置无效。');

    // --disable must be first to ignore .curlrc. No redirect flags, proxies or inherited credentials.
    const common = ['--disable', '--silent', '--globoff', '--noproxy', '*', '--proto', '=https',
      '--no-location', '--max-redirs', '0', '--max-time', '10', '--connect-timeout', '5', '--interface', device];
    if (!address) {
      // DoH and the TLS probe run in a process that never receives the bearer token.
      const probe = await curl([...common, '--head', '--output', process.platform === 'win32' ? 'NUL' : '/dev/null',
        '--write-out', '%{remote_ip}', '--doh-url', resolver, '--url', url], undefined, signal, 128);
      const ip = probe.bytes.toString().trim();
      if (!isIP(ip)) throw new Error('未能解析目录地址。');
      address = isIP(ip) === 6 ? '[' + ip + ']' : ip;
    }

    if (!/^Bearer [!-~]+$/.test(headers.authorization)) throw problem(502, '模型目录凭证格式无效。');
    const authHeader = 'Authorization: ' + headers.authorization + '\n';
    const { bytes, oversized } = await curl([...common, '--resolve', target.hostname + ':' + (target.port || '443') + ':' + address,
      '--header', 'Accept: application/json', '--header', '@-', '--max-filesize', String(maxBytes),
      '--write-out', '\\n%{content_type}\\n%{http_code}', '--url', url], authHeader, signal, maxBytes + 16 * 1024);

    const status = Number(bytes.subarray(-3).toString());
    const boundary = bytes.lastIndexOf(10, bytes.length - 5);
    if (boundary < 0 || bytes.at(-4) !== 10 || status < 200 || status > 599 || !Number.isInteger(status))
      throw new Error('模型目录响应无效。');
    const type = bytes.subarray(boundary + 1, -4).toString().trim();
    const ok = status >= 200 && status < 300;
    if (ok && !/^text\/html\b/i.test(type) && (oversized || boundary > maxBytes)) throw tooLarge();
    const body = ok && ![204, 205].includes(status) ? bytes.subarray(0, boundary) : null;
    return new Response(body, { status, headers: { 'content-type': type } });
  };
}
