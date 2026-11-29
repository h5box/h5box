// Does the kernel's route()/record disagree with where injection actually fires,
// when the connect host is a URL-equivalent of an injected host (userinfo '@')?
const { FetchBackend } = await import('../../../../src/kernel/net/fetch.ts');
const { injectionFor } = await import('../../../../src/kernel/net/fetch-rules.ts');
const { anyHostMatches } = await import('../../../../src/shared/hosts.ts');

const injected = ['api.test'];
const net = new FetchBackend({ injected, fetch: async () => ({ status: 200, statusText:'', headers: [], body: null, url:'', redirected:false, type:'basic' }) });

for (const host of ['api.test', 'x@api.test', 'api.test/p', 'API.TEST']) {
  const url = `https://${host.includes(':') ? '['+host+']' : host}/path`;
  let parsedHost = '(throws)';
  try { parsedHost = new URL(url).hostname; } catch {}
  const kernelRoute = net.route(host);                       // uses raw host
  const viaPage = anyHostMatches(injected, parsedHost);      // worker.web.ts viaPage()
  const injects = parsedHost !== '(throws)' ? !!injectionFor({ 'api.test': { Authorization: 'SECRET' } }, url) : false; // page side
  console.log(`connectHost=${JSON.stringify(host).padEnd(16)} urlHost=${parsedHost.padEnd(10)} kernelRoute=${kernelRoute.padEnd(9)} viaPage=${viaPage} pageInjects=${injects}`);
}
