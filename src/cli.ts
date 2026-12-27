import 'dotenv/config';
import * as readline from 'node:readline';
import chalk from 'chalk';
import gradient from 'gradient-string';
import boxen from 'boxen';
import { MyAgentEngine } from './core/agent-loop';
import { marked } from 'marked';
import TerminalRenderer from 'marked-terminal';

marked.setOptions({
  renderer: new TerminalRenderer({
    firstHeading: chalk.cyan.bold.underline,
    heading: chalk.white.bold,
    strong: chalk.yellow.bold,
    code: chalk.green,
    
    list: (body: string) => body,
    listitem: (text: string) => chalk.white(`  ${text}`), 
   
    hr: () => chalk.gray('\n  ' + '─'.repeat(25) + '\n'),
    
    
  })
});
export function startCLI(engine: MyAgentEngine) {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  console.clear();
  const title = gradient(['#00FFCC', '#FF00FF', '#00FFCC'])('DSH Agent 核心引擎 已就绪');
  console.log('\n ' + title);
  console.log(chalk.gray(' --------------------------------------------------\n'));

  const promptUser = () => {
    // 蓝底白字输入框
    rl.question(chalk.bgBlue.white.bold(' 👤 你 ') + ' ', async (input: string) => {
      const text = input.trim();
      if (!text) { promptUser(); return; }
      if (text === '/quit' || text === '/exit') {
        console.log(gradient.rainbow('\n👋 期待下次再见！\n'));
        rl.close();
        return;
      }

      let spinnerInterval: NodeJS.Timeout | null = null;
      let spinnerFrame = 0;
      const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

      const startSpinner = (msg: string) => {
        if (spinnerInterval) clearInterval(spinnerInterval);
        spinnerInterval = setInterval(() => {
          process.stdout.write(`\r  ${chalk.cyan(spinnerFrames[spinnerFrame++ % spinnerFrames.length])} ${chalk.gray(msg)}`);
        }, 80);
      };

      const stopSpinner = () => {
        if (spinnerInterval) {
          clearInterval(spinnerInterval);
          process.stdout.write('\r' + ' '.repeat(60) + '\r');
          spinnerInterval = null;
        }
      };

      try {
        const answer = await engine.run(text, (event, data) => {
          stopSpinner();
          if (event === 'thinking') {
            startSpinner('Agent 正在深度思考...');
          } 
          else if (event === 'tool_start') {
            const argsStr = data.args.query || data.args.url || JSON.stringify(data.args);
            console.log(chalk.yellow(`  ├─ 🔧 正在调用工具 `) + chalk.bold.cyan(data.name));
            console.log(chalk.gray(`  │  └─ 参数: ${argsStr}`));
            startSpinner(`正在执行 ${data.name}...`);
          } 
          else if (event === 'tool_end') {
            console.log(chalk.green(`  │  └─ ✅ 成功 `) + chalk.gray(`(耗时: ${data.duration}ms)`));
          }
        });

        stopSpinner();

        // 👇 银边黑底卡片，带宽度限制
        const renderedAnswer = marked.parse(answer) as string;
        
                const outputBox = boxen(renderedAnswer, {
          padding: 1,                  
          margin: { top: 1, bottom: 1, left: 1 },
          borderStyle: 'round',        // 圆角
          borderColor: 'gray',         // 银色边框
          // 👇 把原来的 width 删掉，换成下面这行：
          width: process.stdout.columns ? process.stdout.columns - 4 : 80,
          title: chalk.gray.bold('  AI 回答 '),
          titleAlignment: 'left'
        });

        console.log('\n' + outputBox + '\n');
        
      } catch (error: any) {
        stopSpinner();
        console.log(chalk.red(`\n❌ 出错了: ${error.message}\n`));
      }

      // 防止输入流卡死闪退
      setTimeout(() => { promptUser(); }, 100);
    });
  };

  rl.on('SIGINT', () => {
    console.log(gradient.pastel('\n\n👋 检测到 Ctrl+C，程序安全退出。\n'));
    process.exit(0);
  });

  promptUser();
}