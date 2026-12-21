// Loaded with `node --import` (NODE_OPTIONS) into the real Codename: Kaiju server, like route-list.mjs: the two largest
// sizes the app reads (src/limits.ts) are lowered to the numbers of KAIJU_TEST_LIMITS ({ nzbBytes, indexerAnswerBytes }),
// so a suite can send an answer past them without sending hundreds of megabytes. It lowers the very object the server
// reads, from the built file the server itself loads (KAIJU_TEST_LIMITS_FILE), and says so if it could not.
const { limits } = await import(process.env.KAIJU_TEST_LIMITS_FILE);
const lowered = JSON.parse(process.env.KAIJU_TEST_LIMITS);
for (const name of Object.keys(lowered)) if (!(name in limits)) throw new Error(`there is no limit called ${name}`);
Object.assign(limits, lowered);
