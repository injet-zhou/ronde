// Standalone scripts for the test Agent CLI. Each invocation runs in a new process.
export const worker = `
  if(stage==="implement"){
    appendFileSync("README.md","item "+issue.number+"\\n");
    reply({summary:"Updated README",gaps:[]});
  }
`;

export const green = [{ name: "test", command: [process.execPath, "-e", "console.log('pass')"] }];

export const review = `
  if(stage==="review")reply({
    status:"passed",summary:"Checked original and diff",findings:[],gaps:[],risks:["Large file not profiled"],
    probes:[{steps:"Inspect duplicate",expected:"One match",actual:"One match"}],features:[]
  });
`;

export const verification = `
  if(stage==="verify")reply({
    status:"passed",summary:"All behaviors verified",findings:[],gaps:[],risks:[],
    items:request.requirements.map(({id})=>({id,status:"passed",method:"cat README.md",observed:"item "+issue.number,evidence:readFileSync("README.md","utf8")}))
  });
`;

export const maintenance = `
  if(stage==="maintain"){
    appendFileSync(".agents/skills/verify-readme/SKILL.md","\\nVerify that the exact numbered item exists.\\n");
    reply({summary:"Cover the added item",gaps:[],changes:[{
      path:".agents/skills/verify-readme/SKILL.md",requirementIds:["A1"],description:"Check added item",relaxes:false
    }]});
  }
`;

export const visual = `
  if(stage==="assess") reply({...assessment,goalClear:false,changeClear:false,visual:true});
  if(stage==="reframe") reply({page:"/settings",problem:"弱对比",observations:["Settings.tsx low contrast"]});
  if(stage==="sharpen") reply({draft,currentPath:"打开设置",proposal:"增强层次",comparison:"对比截图",page:"/settings",directions:[
    {label:"暖色",rationale:"呼应品牌",svg:'<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="tomato"/></svg>'},
    {label:"冷色",rationale:"贴近正文",svg:'<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10" fill="navy"/></svg>'}
  ]});
`;

// Use only the interface a custom executor receives. No imports from the
// controller, no direct connection to the upstream service.
export const mcpClient = `
  import { strict as assert } from "node:assert";
  import { spawn } from "node:child_process";
  import { createInterface } from "node:readline";
  const clients=JSON.parse(process.env.RONDE_MCP_CONFIG).mcpServers;
  if(stage!=="implement") assert.deepEqual(clients,{});
  async function probeTool(server,tool,expected) {
    const {command,args}=clients[server];
    const child=spawn(command,args,{stdio:["pipe","pipe","inherit"]});
    const reader=createInterface({input:child.stdout})[Symbol.asyncIterator]();
    let id=0;
    const rpc=async(method,params={})=>{
      child.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++id,method,params})+"\\n");
      return JSON.parse((await reader.next()).value).result;
    };
    try{
      await rpc("initialize",{protocolVersion:"2025-06-18"});
      assert.deepEqual((await rpc("tools/list")).tools.map(item=>item.name),[tool]);
      const result=await rpc("tools/call",{name:tool,arguments:{}});
      assert.equal(result.content[0].text,expected);
    }finally{child.stdin.end()}
  }
`;
