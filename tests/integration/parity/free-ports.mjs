// Hold all requested loopback sockets open until every port is assigned so the OS cannot hand out the same port twice.
import http from 'node:http';

export async function freePorts(n = 1) {
  const held = [];
  try {
    for (let i = 0; i < n; i++) {
      const s = http.createServer(() => {});
      await new Promise(r => s.listen(0, '127.0.0.1', r));
      held.push(s);
    }
    return held.map(s => s.address().port);
  } finally {
    await Promise.all(held.map(s => new Promise(r => s.close(r))));
  }
}
