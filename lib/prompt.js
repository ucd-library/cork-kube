import readline from 'readline';

/**
 * @class Prompt
 * @description Simple stdin prompts.  Uses a single shared readline interface so
 * sequential prompts, including piped input, do not conflict.
 */
class Prompt {

  constructor() {
    this.lines = [];
    this.waiting = null;
    this.rl = null;
    this.inputClosed = false;
  }

  /**
   * @method ask
   * @description Prompt the user with a question
   *
   * @param {String} question text to display
   * @param {Object} [opts={}]
   * @param {String} [opts.default] value returned when the user enters nothing
   * @returns {Promise<String>} trimmed answer
   */
  async ask(question, opts={}) {
    if( !this.rl && !this.inputClosed ) {
      this._open();
    }

    if( opts.default ) question += ` [${opts.default}]`;
    process.stdout.write(question+': ');

    let answer;
    if( this.lines.length ) {
      answer = this.lines.shift();
    } else if( this.inputClosed ) {
      this._abort();
    } else {
      answer = await new Promise(resolve => this.waiting = resolve);
    }
    if( !process.stdin.isTTY ) process.stdout.write(answer+'\n');

    return answer.trim() || opts.default || '';
  }

  /**
   * @method confirm
   * @description Prompt the user with a yes/no question.  Defaults to no.
   *
   * @param {String} question text to display
   * @returns {Promise<Boolean>} true if the user answered y/yes
   */
  async confirm(question) {
    let answer = await this.ask(`${question} (y/N)`);
    return ['y', 'yes'].includes(answer.toLowerCase());
  }

  /**
   * @method choose
   * @description Prompt the user to pick from a list, by number or by value.
   * Asks again until the answer is valid.
   *
   * @param {String} question text to display
   * @param {Array<Object>} choices list of {value, description}
   * @param {Object} [opts={}]
   * @param {String} [opts.default] value used when the user enters nothing
   * @param {Boolean} [opts.allowOther] accept answers that are not in the list
   * @returns {Promise<String>} selected value
   */
  async choose(question, choices, opts={}) {
    console.log('');
    choices.forEach((c, i) => {
      console.log(`  ${i+1}) ${c.value}${c.description ? ' - '+c.description : ''}`);
    });

    while( true ) {
      let answer = await this.ask(question, opts);
      if( /^\d+$/.test(answer) && choices[parseInt(answer)-1] ) {
        return choices[parseInt(answer)-1].value;
      }
      if( choices.find(c => c.value === answer) || (opts.allowOther && answer) ) {
        return answer;
      }
      console.log(`Invalid choice: ${answer || '(empty)'}`);
    }
  }

  /**
   * @method close
   * @description Close the readline interface, allowing the process to exit
   */
  close() {
    if( !this.rl ) return;
    this.rl.removeAllListeners('close');
    this.rl.close();
    this.rl = null;
  }

  /**
   * @method _open
   * @description Open the shared readline interface
   */
  _open() {
    this.rl = readline.createInterface({input: process.stdin, output: process.stdout});
    this.rl.on('line', line => {
      if( this.waiting ) {
        let resolve = this.waiting;
        this.waiting = null;
        resolve(line);
      } else {
        this.lines.push(line);
      }
    });
    this.rl.on('close', () => {
      this.inputClosed = true;
      if( this.waiting ) this._abort();
    });
  }

  /**
   * @method _abort
   * @description Exit because there is no more input to answer a prompt
   */
  _abort() {
    console.error('\nInput closed, aborted.');
    process.exit(1);
  }

}

const inst = new Prompt();
export default inst;
