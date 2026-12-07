import { Router } from 'express';
import { z } from 'zod';
import { AdmissionWebError, LocalAdmissionWebService } from '../services/local-admission-web-service.js';
import { AdvertisementRuleError } from '../services/local-advertisement-rules-service.js';
import { WaitingPreviewImageError } from '../services/local-admission-preview-image-service.js';
import { VolumeAvailabilityError } from '../services/volume-resolver.js';
import { AdmissionPlanVolumeMismatchError } from '../services/local-admission-plan-ownership.js';
import { LocalIngestDestinationError } from '../services/local-ingest-destination-service.js';
import { databaseManager } from '../db/database.js';
import {
  SHUTDOWN_HOOK_PRIORITY,
  ServiceShuttingDownError,
  shutdownCoordinator,
  type ShutdownCoordinator
} from '../services/shutdown-coordinator.js';

const mountedIdleWaiters = new Set<() => Promise<void>>();
let unregisterDefaultDrainHook: (() => void) | null = null;

export async function waitForLocalAdmissionWebIdle(): Promise<void> {
  await Promise.allSettled([
    LocalAdmissionWebService.waitForIdle(),
    ...[...mountedIdleWaiters].map((wait) => wait())
  ]);
}

export function registerLocalAdmissionWebDrainHook(
  coordinator: ShutdownCoordinator = shutdownCoordinator
): () => void {
  if (coordinator === shutdownCoordinator) {
    unregisterDefaultDrainHook?.();
    const unregister = coordinator.registerDrainHook(
      'local-admission-web',
      () => waitForLocalAdmissionWebIdle(),
      { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK }
    );
    unregisterDefaultDrainHook = unregister;
    return () => {
      if (unregisterDefaultDrainHook === unregister) {
        unregisterDefaultDrainHook = null;
      }
      unregister();
    };
  }
  return coordinator.registerDrainHook(
    'local-admission-web',
    () => waitForLocalAdmissionWebIdle(),
    { priority: SHUTDOWN_HOOK_PRIORITY.DRAIN_WORK }
  );
}

export function createLocalAdmissionWebRouter(service?:LocalAdmissionWebService) {
  const router=Router();let instance=service,connection:import('node:sqlite').DatabaseSync|undefined;
  const current=()=>{if(service)return service;const db=databaseManager.connection;if(db!==connection){connection=db;instance=new LocalAdmissionWebService(db);}return instance!;};
  const waiter = service
    ? (() => {
        const ref = new WeakRef(service);
        const fn = async () => {
          const target = ref.deref();
          if (!target) {
            mountedIdleWaiters.delete(fn);
            return;
          }
          await target.waitForIdle();
        };
        return fn;
      })()
    : async () => {
        await instance?.waitForIdle();
      };
  mountedIdleWaiters.add(waiter);
  registerLocalAdmissionWebDrainHook();
  const id=z.string().uuid(),number=z.coerce.number().int().positive();
  router.get('/settings',(req,res)=>res.json(current().settings(req.query.creatorId?number.parse(req.query.creatorId):undefined)));
  router.get('/ad-rules',(_req,res)=>res.json(current().listAdvertisementRules()));
  router.post('/ad-rules',(req,res)=>res.status(201).json(current().createAdvertisementRule(req.body)));
  router.patch('/ad-rules/:ruleId',(req,res)=>res.json(current().updateAdvertisementRule(number.parse(req.params.ruleId),req.body)));
  router.get('/workspace',async(req,res)=>res.json(await current().workspace(req.query.volumeId?number.parse(req.query.volumeId):undefined)));
  router.get('/creators',(req,res)=>res.json(current().creators(z.string().max(500).default('').parse(req.query.q),number.default(1).parse(req.query.page),number.max(50).default(20).parse(req.query.pageSize))));
  router.post('/collections/previews',async(req,res)=>res.status(201).json(await current().previewCollection(req.body)));
  router.get('/collections',(req,res)=>res.json(current().collections(number.default(1).parse(req.query.page))));
  router.get('/collections/:id',(req,res)=>res.json(current().collection(id.parse(req.params.id))));
  router.get('/collections/:id/scope',(req,res)=>res.json(current().collectionScope(id.parse(req.params.id))));
  router.get('/collections/:id/suspected-ads',(req,res)=>res.json(current().suspectedAdsForCollection(id.parse(req.params.id))));
  router.post('/collections/:id/repreview',async(req,res)=>res.status(201).json(await current().repreviewCollection(id.parse(req.params.id),req.body)));
  router.post('/collections/:id/remaining-preview',async(req,res)=>{z.object({}).strict().parse(req.body);res.status(201).json(await current().remainingCollection(id.parse(req.params.id)));});
  router.post('/collections/:id/cleanup-empty-parents',async(req,res)=>{z.object({}).strict().parse(req.body);res.json(await current().cleanupEmptyParents(id.parse(req.params.id)));});
  router.post('/collections/:id/execute',async(req,res)=>res.status(202).json(await current().executeCollection(id.parse(req.params.id),req.body)));
  router.post('/collections/:id/resume',(req,res)=>res.status(202).json(current().resumeCollection(id.parse(req.params.id),req.body)));
  router.put('/settings',async(req,res)=>res.json(await current().saveSettings(z.object({waitingRoot:z.string().min(1).max(4000)}).strict().parse(req.body).waitingRoot)));
  router.get('/directories',async(req,res)=>res.json(await current().directories(number.parse(req.query.creatorId),z.string().optional().parse(req.query.parent),req.query.volumeId?number.parse(req.query.volumeId):undefined)));
  router.get('/works',(req,res)=>res.json(current().works(number.parse(req.query.creatorId),z.string().max(500).default('').parse(req.query.q),number.default(1).parse(req.query.page),number.max(50).default(24).parse(req.query.pageSize))));
  router.post('/previews',async(req,res)=>res.status(201).json(await current().preview(req.body)));
  router.get('/batches',(req,res)=>res.json(current().list(number.optional().parse(req.query.creatorId),number.default(1).parse(req.query.page))));
  router.get('/batches/:id',(req,res)=>res.json(current().get(id.parse(req.params.id))));
  router.get('/batches/:id/items',(req,res)=>res.json(current().items(id.parse(req.params.id),number.default(1).parse(req.query.page),number.max(100).default(24).parse(req.query.pageSize))));
  router.get('/batches/:id/suspected-ads',(req,res)=>res.json(current().suspectedAdsForBatch(id.parse(req.params.id))));
  router.get('/batches/:id/items/:itemKey/preview-image',async(req,res)=>{
    const batchId=id.parse(req.params.id);
    const itemKey=z.string().min(1).max(200).parse(req.params.itemKey);
    const relPath=z.string().min(1).max(2000).parse(req.query.path);
    const width=req.query.w!==undefined?z.coerce.number().int().min(1).max(4096).parse(req.query.w):undefined;
    const buffer=await current().previewWaitingImage(batchId,itemKey,relPath,width);
    res.setHeader('Content-Type','image/webp');
    res.setHeader('Cache-Control','private, no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Vary','Cookie');
    res.status(200).send(buffer);
  });
  router.post('/batches/:id/execute',async(req,res)=>res.status(202).json(await current().execute(id.parse(req.params.id),req.body)));
  router.post('/batches/:id/resume',(req,res)=>res.status(202).json(current().resume(id.parse(req.params.id),req.body)));
  router.post('/batches/:id/repreview',async(req,res)=>res.status(201).json(await current().repreview(id.parse(req.params.id),z.object({keys:z.array(z.string().min(1)).max(500).optional()}).strict().parse(req.body).keys)));
  router.use((error:unknown,_req:import('express').Request,res:import('express').Response,next:import('express').NextFunction)=>{
    if(error instanceof ServiceShuttingDownError)res.status(error.status).json({ok:false,code:error.code,message:error.message});
    else if(error instanceof VolumeAvailabilityError)res.status(error.status).json(error.toResponseBody());
    else if(error instanceof AdmissionPlanVolumeMismatchError)res.status(error.status).json({ok:false,code:error.code,message:error.message});
    else if(error instanceof LocalIngestDestinationError)res.status(error.status).json({ok:false,code:error.code,message:error.message});
    else if(error instanceof AdvertisementRuleError)res.status(error.status).json({ok:false,message:error.message,...(error.details??{})});
    else if(error instanceof WaitingPreviewImageError)res.status(error.status).json({ok:false,message:error.message});
    else if(error instanceof AdmissionWebError)res.status(error.status).json({message:error.message});
    else next(error);
  });
  return router;
}
