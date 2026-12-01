import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { Readable } from 'node:stream';

const restricted = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) {
  restricted.addSubnet(address, prefix, 'ipv4');
}
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) {
  restricted.addSubnet(address, prefix, 'ipv6');
}
const ipv6Global = new BlockList();
ipv6Global.addSubnet('2000::', 3, 'ipv6');

export function isPublicDeliveryAddress(address) {
  const family = isIP(address);
  if (family === 4) return !restricted.check(address, 'ipv4');
  if (family === 6) return ipv6Global.check(address, 'ipv6') && !restricted.check(address, 'ipv6');
  return false;
}

export function deliveryLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, family: options.family || 0 }, (error, answers) => {
    if (error) return callback(error);
    const publicAnswers = answers.filter(({ address }) => isPublicDeliveryAddress(address));
    if (!publicAnswers.length) {
      return callback(Object.assign(new Error('Delivery destination is not public'), { code: 'DELIVERY_PRIVATE_ADDRESS' }));
    }
    // These are the exact addresses dialed by Node; no second resolver lookup.
    if (options.all) return callback(null, publicAnswers);
    const { address, family } = publicAnswers[0];
    callback(null, address, family);
  });
}

export function publicDeliveryRequest(url, signal, headers) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) && !isPublicDeliveryAddress(hostname)) {
    return Promise.reject(Object.assign(new Error('Delivery destination is not public'), { code: 'DELIVERY_PRIVATE_ADDRESS' }));
  }
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.get(url, { signal, headers, lookup: deliveryLookup, agent: false }, incoming => {
      const status = incoming.statusCode;
      const responseHeaders = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value != null) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
      }
      const noBody = [204, 205, 304].includes(status);
      if (noBody) incoming.resume();
      resolve(new Response(noBody ? null : Readable.toWeb(incoming), { status, headers: responseHeaders }));
    });
    request.on('error', reject);
  });
}
