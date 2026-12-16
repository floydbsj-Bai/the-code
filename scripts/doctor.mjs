import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capabilityStatus } from '../src/foundation-server.mjs';
import { assertBrowserInstallation } from '../src/builtin-browser.mjs';
import { resolveRuntimeLayout } from '../src/runtime-layout.mjs';
import { requireEngineSupport } from '../src/engine-support.mjs';

const clientRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const layout=resolveRuntimeLayout({clientRoot,argv:process.argv.slice(1)});
const report=await capabilityStatus({clientRoot,workspaceRoot:path.dirname(clientRoot)});
report.runtime={root:layout.runtimeRoot,dataMode:layout.dataMode,selection:layout.runtimeSelection};
report.checks={};
for (const [name,work] of [['engineComponents',()=>requireEngineSupport(layout.enginePath)],['isolatedBrowser',()=>assertBrowserInstallation(clientRoot)]]) {
  try { await work(); report.checks[name]={passed:true}; }
  catch(error) {report.checks[name]={passed:false,error:error.message};}
}
report.result=Object.values(report.checks).every(item=>item.passed)&&report.tools.filter(item=>['node.exe','rg.exe'].includes(item.tool)).every(item=>item.available)?'passed':'incomplete';
report.inferenceRequests=0;
process.stdout.write(JSON.stringify(report,null,2)+'\n');
if(report.result!=='passed')process.exitCode=1;
