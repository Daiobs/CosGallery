import { requestJson } from './http';
import type {
  AdmissionBatch,
  AdmissionDirectories,
  AdmissionExecuteInput,
  AdmissionItem,
  AdmissionPage,
  AdmissionPreviewInput,
  AdmissionResumeInput,
  AdmissionSettings,
  AdmissionWork,
  CreateAdvertisementRuleInput,
  LocalAdvertisementRule,
  LocalAdvertisementRulesResponse,
  SuspectedAdvertisementResponse,
  UpdateAdvertisementRuleInput
} from '../types/local-admission';
import type { AdmissionWorkspace, AdmissionCreator, AdmissionCollection, AdmissionCollectionExecuteInput } from '../types/local-admission';

const root = '/api/admin/local-admission';
const id = (value: string) => encodeURIComponent(value);
const send = <T>(path: string, input: unknown, method = 'POST') => requestJson<T>(`${root}${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
export const fetchAdmissionSettings = (creatorId?: number) => requestJson<AdmissionSettings>(`${root}/settings${creatorId != null && Number.isSafeInteger(creatorId) && creatorId > 0 ? `?creatorId=${creatorId}` : ''}`);
export const saveAdmissionSettings = (waitingRoot: string) => send<AdmissionSettings>('/settings', { waitingRoot }, 'PUT');
export const fetchAdmissionDirectories = (creatorId: number, parent?: string, volumeId?: number) => requestJson<AdmissionDirectories>(`${root}/directories?${new URLSearchParams({ creatorId: String(creatorId), ...(parent ? { parent } : {}), ...(volumeId ? { volumeId: String(volumeId) } : {}) })}`);
export const createAdmissionPreview = (input: AdmissionPreviewInput) => send<AdmissionBatch>('/previews', input);
export const fetchAdmissionBatches = (creatorId: number, page = 1) => requestJson<AdmissionPage<AdmissionBatch>>(`${root}/batches?creatorId=${creatorId}&page=${page}&pageSize=20`);
export const fetchAdmissionBatch = (batchId: string) => requestJson<AdmissionBatch>(`${root}/batches/${id(batchId)}`);
export const fetchAdmissionItems = (batchId: string, page = 1, pageSize = 50) => requestJson<AdmissionPage<AdmissionItem>>(`${root}/batches/${id(batchId)}/items?page=${page}&pageSize=${pageSize}`);
export const executeAdmission = (batchId: string, input: AdmissionExecuteInput) => send<AdmissionBatch>(`/batches/${id(batchId)}/execute`, input);
export const resumeAdmission = (batchId: string, input: AdmissionResumeInput) => send<AdmissionBatch>(`/batches/${id(batchId)}/resume`, input);
export const repreviewAdmission = (batchId: string, keys?: string[]) => send<AdmissionBatch>(`/batches/${id(batchId)}/repreview`, keys ? { keys } : {});
export const fetchAdmissionWorks = (creatorId: number, q: string, page = 1) => requestJson<AdmissionPage<AdmissionWork>>(`${root}/works?${new URLSearchParams({ creatorId: String(creatorId), q, page: String(page), pageSize: '20' })}`);
export const fetchAdmissionWorkspace = (volumeId?: number) => requestJson<AdmissionWorkspace>(`${root}/workspace${volumeId ? `?volumeId=${volumeId}` : ''}`);
export const searchAdmissionCreators = (q:string,page=1) => requestJson<AdmissionPage<AdmissionCreator>>(`${root}/creators?${new URLSearchParams({q,page:String(page),pageSize:'20'})}`);
export const previewAdmissionCollection = (scopes:AdmissionPreviewInput[]) => send<AdmissionCollection>('/collections/previews',{scopes});
export const fetchAdmissionCollections = (page=1) => requestJson<AdmissionPage<AdmissionCollection>>(`${root}/collections?page=${page}`);
export const fetchAdmissionCollection = (collectionId:string) => requestJson<AdmissionCollection>(`${root}/collections/${id(collectionId)}`);
export const fetchAdmissionCollectionScope = (collectionId:string) => requestJson<{scopes:AdmissionPreviewInput[]}>(`${root}/collections/${id(collectionId)}/scope`);
export const repreviewAdmissionCollection = (collectionId:string,scopes?:AdmissionPreviewInput[]) => send<AdmissionCollection>(`/collections/${id(collectionId)}/repreview`,scopes?{scopes}:{});
export const refreshAdmissionCollectionDirectories = (collectionId:string) => send<AdmissionCollection>(`/collections/${id(collectionId)}/repreview`,{refreshDirectories:true});
export const executeAdmissionCollection = (collectionId:string,input:AdmissionCollectionExecuteInput) => send<AdmissionCollection>(`/collections/${id(collectionId)}/execute`,input);
export const resumeAdmissionCollection = (collectionId:string,input:AdmissionResumeInput) => send<AdmissionCollection>(`/collections/${id(collectionId)}/resume`,input);
export const previewRemainingAdmissionCollection = (collectionId:string) => send<AdmissionCollection>(`/collections/${id(collectionId)}/remaining-preview`,{});
export const cleanupAdmissionCollectionParents = (collectionId:string) => send<AdmissionCollection>(`/collections/${id(collectionId)}/cleanup-empty-parents`,{});
export const fetchAdvertisementRules = () => requestJson<LocalAdvertisementRulesResponse>(`${root}/ad-rules`);
export const createAdvertisementRule = (input: CreateAdvertisementRuleInput) => send<{ rule: LocalAdvertisementRule; rulesVersion: string }>('/ad-rules', input, 'POST');
export const updateAdvertisementRule = (ruleId: number, input: UpdateAdvertisementRuleInput) => send<{ rule: LocalAdvertisementRule; rulesVersion: string }>(`/ad-rules/${ruleId}`, input, 'PATCH');
export const fetchCollectionSuspectedAds = (collectionId: string) => requestJson<SuspectedAdvertisementResponse>(`${root}/collections/${id(collectionId)}/suspected-ads`);
export const fetchBatchSuspectedAds = (batchId: string) => requestJson<SuspectedAdvertisementResponse>(`${root}/batches/${id(batchId)}/suspected-ads`);
export const waitingPreviewImageUrl = (batchId: string, itemKey: string, relativePath: string, width = 320) =>
  `${root}/batches/${id(batchId)}/items/${id(itemKey)}/preview-image?path=${encodeURIComponent(relativePath.replaceAll('\\', '/'))}&w=${Math.max(120, Math.min(480, Math.round(width)))}`;
