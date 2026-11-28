import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AccountStore } from './account-store.mjs';
import { Operations } from './operations.mjs';

const [action, loginName] = process.argv.slice(2);
if (!['grant', 'revoke'].includes(action) || !/^[a-zA-Z0-9_]{3,32}$/.test(loginName || '')) {
  console.error('Usage: npm run operator -- grant|revoke <loginName>');
  process.exitCode = 1;
} else {
  const envFile = fileURLToPath(new URL('../.env', import.meta.url));
  if (!process.env.ACCOUNTS_DB && existsSync(envFile)) process.loadEnvFile(envFile);
  const store = new AccountStore();
  try {
    new Operations(store.db).setOperator(loginName, action === 'grant');
    console.log('权限已更新，该账号需要重新登录。');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally { store.close(); }
}
