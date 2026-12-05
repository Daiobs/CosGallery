import fs from 'node:fs/promises';
import path from 'node:path';
import { openGuardedDatabase } from '../db/database-open-guard.js';

const help=`Local folder admission (Node 24)
  local-folder-admission preview <absolute-scope.json> [--volume <volume-id>]
  local-folder-admission apply <absolute-confirmed-plan.json>
  local-folder-admission resume <absolute-confirmed-plan.json>
  local-folder-admission recover <absolute-confirmed-removals.json>
  local-folder-admission preview-recycle-advertisements <absolute-scope.json>
  local-folder-admission recycle-advertisements <absolute-confirmed-advertisements.json>
  local-folder-admission decide <absolute-decision.json>
Scope: {creatorId,inputRoot,directories:["original directory name"],targetVolumeId?,sourceEvidenceId?,acceptExistingVersion?}
sourceEvidenceId records batch provenance only; it never satisfies acquisition.
Advertisement preview scope: {planId,itemKeys:["exact completed item key"]}.
Review the returned exact files, set confirmed:true and reason before recycle-advertisements.
Decisions: bind-source | exclude-source | accept-version | primary | revoke | link-evidence.
link-evidence records post-admission provenance without changing an old plan.
All commands require explicit DATA_ROOT, DB_DIR, GALLERY_ROOT, THUMBNAILS_DIR,
PREVIEWS_DIR. Preview opens the existing database read-only and prints JSON.
Apply/resume never start queues; only the selected directories are indexed.
See docs/local-folder-admission.md. Default is help, never apply.`;

async function main(){
  const [command='help',filename,...extra]=process.argv.slice(2);
  if(command==='help'||command==='--help'){process.stdout.write(help+'\n');return;}
  // Reserve stdout for a single machine-readable result, including real scanner runs.
  console.log=console.error;console.info=console.error;
  let cliVolumeId:number|undefined;
  const remainingExtra:string[]=[];
  for(let i=0;i<extra.length;i+=1){
    if(extra[i]==='--volume'&&i+1<extra.length){
      const parsed=Number(extra[i+1]);
      if(!Number.isSafeInteger(parsed)||parsed<=0)throw Error('--volume requires a positive integer volume ID');
      cliVolumeId=parsed;i+=1;continue;
    }
    remainingExtra.push(extra[i]!);
  }
  if(!['preview','apply','resume','recover','decide','preview-recycle-advertisements','recycle-advertisements'].includes(command)||!filename||!path.isAbsolute(filename)||remainingExtra.length)throw Error(help);
  if(cliVolumeId!==undefined&&command!=='preview')throw Error('--volume is only supported with the preview command');
  for(const key of ['DATA_ROOT','DB_DIR','GALLERY_ROOT','THUMBNAILS_DIR','PREVIEWS_DIR'])if(!process.env[key]||!path.isAbsolute(process.env[key]!))throw Error(`Explicit absolute ${key} is required`);
  const input=JSON.parse(await fs.readFile(filename,'utf8'));
  const {appConfig}=await import('../config/env.js');
  process.stderr.write(`STORAGE ${JSON.stringify({dataRoot:appConfig.dataRoot,dbDir:appConfig.dbDir,galleryRoot:appConfig.galleryRoot,thumbnailsDir:appConfig.thumbnailsDir,previewsDir:appConfig.previewsDir})}\n`);
  const {LocalFolderAdmissionService}=await import('../services/local-folder-admission-service.js');
  const {databaseManager}=await import('../db/database.js');
  const readOnly=command==='preview'||command==='preview-recycle-advertisements';
  const db=readOnly?openGuardedDatabase(appConfig.databasePath,{mode:'read',nodeEnv:appConfig.nodeEnv}):databaseManager.connection;
  try {
    let result:unknown;
    const service=new LocalFolderAdmissionService(db,appConfig.galleryRoot);
    if(command==='preview')result=await service.preview(cliVolumeId!==undefined?{...input,targetVolumeId:cliVolumeId}:input);
    else if(command==='preview-recycle-advertisements')result=await service.previewAdvertisementRecycling(input);
    else if(command==='recycle-advertisements')result=await service.recycleAdvertisements(input);
    else if(command==='recover')result=await service.recover(input);
    else if(command==='apply'||command==='resume')result=await service.apply(input);
    else {
      if(input.confirmed!==true)throw Error('Decision requires confirmed:true');
      const {WorkIdentityService}=await import('../services/work-identity-service.js');
      const identity=new WorkIdentityService(db);
      const {z}=await import('zod');const id=z.number().int().positive();const reason=z.string().trim().min(1);
      switch(input.kind){
        case 'link-evidence':{const {SourceEvidenceService}=await import('../services/source-evidence-service.js');result=new SourceEvidenceService(db).linkAdmission(z.object({observationId:id,creatorId:id,workId:id,localWorkId:id.optional(),reason,key:reason}).parse(input));break;}
        case 'bind-source':result={decisionId:identity.bindSource(z.object({workId:id,collectionId:id,sourceWorkId:reason,reason,key:reason}).parse(input))};break;
        case 'exclude-source':{const d=z.object({localWorkId:id,sourceWorkId:id,reason,key:reason}).parse(input);result={decisionId:identity.excludeSource(d.localWorkId,d.sourceWorkId,d.reason,d.key)};break;}
        case 'primary':{const d=z.object({localWorkId:id,reason}).parse(input);identity.choosePrimary(d.localWorkId,d.reason);result={completed:true};break;}
        case 'revoke':{const d=z.object({decisionId:id,reason}).parse(input);identity.revoke(d.decisionId,d.reason);result={completed:true};break;}
        case 'accept-version':{const {ArchiveLocalFulfillmentService}=await import('../services/archive-local-fulfillment-service.js');result=new ArchiveLocalFulfillmentService(db).accept(z.object({decisionKey:reason,sourceWorkId:id,localWorkId:id,taskIds:z.array(id),reason}).parse(input));break;}
        default:throw Error('Unknown explicit decision kind');
      }
    }
    process.stdout.write(JSON.stringify(result,null,2)+'\n');
  } finally {if(readOnly)db.close();else databaseManager.close();}
}
void main().catch(error=>{process.stderr.write((error instanceof Error?error.message:String(error))+'\n');process.exitCode=1;});
