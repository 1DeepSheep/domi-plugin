import { workflowModel } from "../../workflow-models.mjs";
import { visibleModels } from "./codex-discovery.cjs";

export const AUTO = Object.freeze({ mode:"auto" });
const levels = {最低:"minimal",低:"low",中:"medium",高:"high",超高:"xhigh",最高:"max"};
export const supported = m => (m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort || e.id || e);
export function preferenceLabel(p) {
  return p?.mode === "manual" ? p.model + " · " + (p.reasoningEffort || "默认强度") : "自动跟随 Codex";
}
export async function catalog(server) {
  const {data} = await visibleModels(server, 15000);
  const models = data.map(m => ({...m,id:m.id || m.model})).filter(m=>m.id && !m.hidden);
  if (!models.length) throw Error("Codex 没有返回可用模型，未提交任务。");
  const {config} = await server.request("config/read", {includeLayers:false});
  const primary = models.find(m=>m.id===config?.model) || models.find(m=>m.isDefault) || models[0];
  return {models,primary,effort:config?.model_reasoning_effort};
}
export function selectModel(list, pref, role) {
  const {models,primary,effort}=list;
  if (pref?.mode === "manual") {
    const m=models.find(x=>x.id===pref.model);
    if (!m || (pref.reasoningEffort && !supported(m).includes(pref.reasoningEffort)))
      throw Error("指定的模型或推理强度已不可用。发送 /模型 重新选择，或 /模型 自动。");
    return {model:m.id,reasoningEffort:pref.reasoningEffort || m.defaultReasoningEffort};
  }
  if (role==="premium" || role==="economy") {
    const model=workflowModel(models,role,{selected:primary.id});
    return {model:model.id,reasoningEffort:role==="premium"?"max":"medium"};
  }
  return {model:primary.id,reasoningEffort:supported(primary).includes(effort)?effort:primary.defaultReasoningEffort};
}
export function modelCommand(text, list, previous, displayed = []) {
  const [arg,raw,extra]=text.trim().toLowerCase().split(/\s+/).slice(1);
  if (extra) throw Error("格式为 /模型 模型名 推理强度");
  if (!arg) {
    const rows = list.models.map((m,i)=>(i+1)+". "+m.id+(m===list.primary?"（Codex 默认）":""));
    return {displayed:list.models.map(m=>m.id),text:[preferenceLabel(previous),...rows,
      "发送 /模型 1 或 /模型 模型名 high，可用 /模型 自动 恢复自动选择。"].join("\n")};
  }
  if (/^(auto|reset|default|自动|重置|默认)$/.test(arg) && !raw) return {preference:AUTO};
  let match;
  if (/^\d+$/.test(arg)) match=list.models.find(m=>m.id===displayed[Number(arg)-1]);
  else {
    const name=({智能:"astra",均衡:"terra",快速:"luna"})[arg] || arg;
    match=list.models.find(m=>[name,"gpt-"+name].includes(m.id.toLowerCase()));
    if(!match && /^(astra|terra|luna|sol)$/.test(name)) match=list.models.filter(m=>m.id.endsWith("-"+name)).sort((a,b)=>b.id.localeCompare(a.id,"en",{numeric:true}))[0];
  }
  if (!match) throw Error("模型未列出或编号已失效，请先发送 /模型 查看当前可用选项。");
  const p={mode:"manual",model:match.id,reasoningEffort:levels[raw] || raw || match.defaultReasoningEffort};
  selectModel(list,p);
  return {preference:p};
}
