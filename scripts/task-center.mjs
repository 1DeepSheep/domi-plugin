import {localCommand} from "./wechat-bridge/src/control.js";
import {STATE_DIR} from "./wechat-bridge/src/state.js";
const [action="list",...args]=process.argv.slice(2);
try{
  const value=await localCommand(STATE_DIR,action,action==="new"?undefined:args.shift()?.toUpperCase(),args.join(" "));
  console.log(JSON.stringify(value));
  if(value?.ok===false) process.exitCode=1;
}catch(e){console.error(e.message);process.exitCode=1}
