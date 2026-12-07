// 假 CLI 工具（子仓库场景）：起草 Jira 时输出四段说明；否则在 FAKE_REPO 里切分支、改文件，并输出 [[JIRA]] 清单
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(process.env.FAKE_LOG_DIR, `prompt-${Date.now()}.txt`), input);
  if (input.includes('起草修复说明')) {
    console.log('【问题原因】\n收费日期取了当前时间（历史遗留）\n【解决方案】\n改 a.txt\n【影响范围】\n仅影响收费记录\n【预防措施】\n增加单元测试\n【备注】\n收费日期沿用原记录');
    return;
  }
  const repo = process.env.FAKE_REPO;
  execFileSync('git', ['checkout', '-q', '-b', 'test/V1'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'fixed by nested fake\n');
  console.log('改了 a.txt\n\n[[JIRA]]\n- WUYE-20 已修复\n| WUYE-21 | 未修复：缺少耗时数据 |\n[[/JIRA]]');
});
