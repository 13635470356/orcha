// 假 CLI 工具：从 stdin 读提示词。起草 Jira 时输出四段说明，否则修改 a.txt
import fs from 'node:fs';
let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  if (input.includes('起草修复说明')) {
    console.log('【问题原因】\n页码换算错误（回归）\n【解决方案】\n修改 a.txt\n【影响范围】\n仅影响列表页\n【预防措施】\n增加边界检查\n【备注】\n修复页码偏移');
  } else {
    fs.writeFileSync('a.txt', 'fixed by fake tool\n');
    console.log('已修改 a.txt');
  }
});
