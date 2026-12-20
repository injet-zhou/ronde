import { fixtureTransport } from "./transport.ts";
import type { TestContext } from "node:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enableVerify, lab } from "./fixture.ts";

export function githubLab(t: TestContext) {
  const f = lab(t, [], { forge: "github" });
  const stub = join(f.root, "gh");
  f.env.PATH = f.root + ":" + process.env.PATH;
  fixtureTransport(f);
  const gh = (response: string) => {
    writeFileSync(
      stub,
      `#!/usr/bin/env node
const fs=require("node:fs");
const args=process.argv.slice(2);
const request=args.includes("--input")?JSON.parse(fs.readFileSync(0,"utf8")):{};
if(args[1]==="graphql")fs.appendFileSync(__dirname+"/queries",JSON.stringify(request)+"\\n");
function send(data,code=0){fs.writeFileSync(1,JSON.stringify(data));process.exit(code);}
function issue(number,blockedBy=[],closedBy=[],state="OPEN"){
  return {number,title:"Issue "+number,body:"Task "+number,state,
    labels:{nodes:[{name:"pick-me"}],pageInfo:{hasNextPage:false}},
    blockedBy:{nodes:blockedBy.map(n=>({number:n,repository:{nameWithOwner:"dev/notes"}})),pageInfo:{hasNextPage:false}},
    closedByPullRequestsReferences:{nodes:closedBy,pageInfo:{hasNextPage:false}}};
}
function pages(nodes,cursor=null){
  return {data:{repository:{issues:{nodes,pageInfo:{hasNextPage:!!cursor,endCursor:cursor}}}}};
}
${response}
fs.writeFileSync(2,"unexpected gh args "+JSON.stringify(args));
process.exit(2);
`,
    );
    chmodSync(stub, 0o700);
  };
  return { ...f, gh };
}

export const fakeApi = `
const root=__dirname;
const file=root+"/pr.json";
const pr=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,"utf8")):null;
const head=()=>require("node:child_process").execFileSync("git",["--git-dir",root+"/remote.git","rev-parse","ronde/issue-7"],{encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
if(args[0]==="api"&&args[1]==="graphql"){
  if(request.query.includes("RequiredChecks"))send({data:{repository:{ref:{
    branchProtectionRule:null,rules:{pageInfo:{hasNextPage:false},nodes:[]},
  }}}});
  if(request.variables.number)send({data:{repository:{issue:issue(request.variables.number)}}});
  send(pages([issue(7)]));
}
if(args[0]==="api"&&args[1].startsWith("repos/dev/notes/pulls")){
  if(args.includes("POST")){
    fs.appendFileSync(root+"/created","1");
    if(pr||request.draft!==true||request.base!=="main"||request.head!=="ronde/issue-7")process.exit(1);
    const value={number:42,base:{ref:"main"},head:{ref:request.head,sha:head(),repo:{full_name:"dev/notes"}},
      body:request.body,html_url:"https://github.com/dev/notes/pull/42",state:"open",merged_at:null,draft:true};
    fs.writeFileSync(file,JSON.stringify(value));
    if(fs.existsSync(root+"/kill-after-create")){
      fs.unlinkSync(root+"/kill-after-create");
      process.kill(process.ppid,"SIGKILL");
    }
    send(value);
  }
  if(pr)pr.head.sha=head();
  if(args.includes("PATCH")){Object.assign(pr,request);fs.writeFileSync(file,JSON.stringify(pr));send(pr);}
  if(args[1].includes("?"))send(pr?[pr]:[]);
  if(args[1].endsWith("/42"))send(pr);
}
if(args[0]==="pr"&&args[1]==="ready"){
  pr.draft=args.includes("--undo");fs.writeFileSync(file,JSON.stringify(pr));send({});
}
if(args[0]==="pr"&&args[1]==="checks"){
  send([{name:"ci",state:"SUCCESS",bucket:"pass",link:"https://example.invalid/ci",description:"ok"}]);
}
`;

export function ghFlow(t: TestContext) {
  const f = githubLab(t);
  enableVerify(f);
  f.configure({
    checks: [{ name: "test", command: [process.execPath, "-e", "console.log('ok')"] }],
  });
  f.gh(fakeApi);
  f.setup(`
    if(stage==="implement"){
      appendFileSync("README.md","item 7");
      reply({summary:"done",gaps:[]});
    }
    if(stage==="review")reply({status:"passed",summary:"checked",gaps:[],findings:[],risks:[],features:[],
      probes:[{steps:"Count matches",expected:"1",actual:"1"}]});
    if(stage==="verify")reply({status:"passed",summary:"verified",gaps:[],findings:[],risks:[],
      items:request.requirements.map(r=>({id:r.id,status:"passed",method:"read",observed:"new item",evidence:"item 7"}))});
  `);
  return f;
}
