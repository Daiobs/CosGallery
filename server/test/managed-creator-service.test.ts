import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { schemaSql } from '../src/db/schema.js';
import { ManagedCreatorService } from '../src/services/managed-creator-service.js';
import { ArchiveCatalogQueryService } from '../src/services/archive-catalog-query-service.js';
import { LocalCreatorFolderBridgeService, normalizedAbsoluteCreatorPath } from '../src/services/local-creator-folder-bridge-service.js';
import { completeManagedCreatorMigration } from '../src/db/managed-creator-migration.js';

describe('managed creator canonical ownership', () => {
  let db:DatabaseSync, service:ManagedCreatorService, query:ArchiveCatalogQueryService;
  beforeEach(() => { db=new DatabaseSync(':memory:'); db.exec(schemaSql); service=new ManagedCreatorService(db,'G:/gallery'); query=new ArchiveCatalogQueryService(db); });
  afterEach(() => db.close());
  const rows=(table:string)=>JSON.stringify(db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const folder=(name:string,folderPath=name)=>Number(db.prepare('INSERT INTO folders(slug,name,folder_path) VALUES(?,?,?)').run(name,name,folderPath).lastInsertRowid);
  function local(creatorId:number,relative:string,absolute=`G:/gallery/${relative}`) {
    return Number(db.prepare(`INSERT INTO archive_catalog_local_creator_folders
      (creator_id,root_path,relative_path,absolute_path,folder_name,match_status,scanned_at) VALUES(?,'G:/gallery',?,?,?,'matched','fixed')`)
      .run(creatorId,relative,absolute,relative).lastInsertRowid);
  }
  function seedSource(creatorId:number,creatorName:string,postId='source1') {
    const now='2026-09-01T00:00:00.000Z';
    db.prepare(`INSERT OR IGNORE INTO archive_catalog_creator_sources(creator_id,source,source_creator_id,source_display_name,first_seen_at,last_seen_at) VALUES(?,'costuan',?,?,?,?)`)
      .run(creatorId,`costuan:${postId}`,creatorName,now,now);
    db.prepare(`INSERT OR IGNORE INTO archive_catalog_creator_aliases(creator_id,alias,normalized_alias,source,created_at) VALUES(?,?,?,'costuan',?)`)
      .run(creatorId,creatorName,creatorName.toLocaleLowerCase().replace(/\s+/g,''),now);
    const colId=Number(db.prepare(`INSERT INTO archive_catalog_collections(creator_id,source,source_collection_id,title,observed_at,is_active,created_at,updated_at) VALUES(?,'costuan',?,?,?,1,?,?)`)
      .run(creatorId,postId,`${creatorName}合集`,now,now,now).lastInsertRowid);
    const workId=Number(db.prepare(`INSERT INTO archive_catalog_works(creator_id,display_title,created_at,updated_at) VALUES(?,'Test work',?,?)`)
      .run(creatorId,now,now).lastInsertRowid);
    const sourceWorkId=Number(db.prepare(`INSERT INTO archive_catalog_source_works(work_id,collection_id,source,source_work_id,source_order,source_order_label,source_title,raw_title,is_active,first_seen_at,last_seen_at) VALUES(?,?,'costuan','NO.001',1,'NO.001','Test work','Test work',1,?,?)`)
      .run(workId,colId,now,now).lastInsertRowid);
    return { colId, workId, sourceWorkId };
  }
  it('excludes seed provenance from displayed source counts but preserves historical identity and search', () => {
    const creator=service.create({name:'Alpha'});
    db.prepare(`INSERT INTO archive_catalog_creator_sources(creator_id,source,source_creator_id,source_display_name,first_seen_at,last_seen_at)
      VALUES(?,'hentaiclub','old-id','Alpha','fixed','fixed')`).run(creator.id);
    db.prepare(`INSERT INTO archive_catalog_creator_aliases(creator_id,alias,normalized_alias,source) VALUES(?,'Old Alpha','oldalpha','hentaiclub')`).run(creator.id);
    const before=rows('archive_catalog_creator_sources')+rows('archive_catalog_creator_aliases');
    expect(query.listCreators({page:1,limit:50,hasSource:'no'}).items.map(c=>c.id)).toContain(creator.id);
    expect(query.listCreators({page:1,limit:50,hasSource:'yes'}).total).toBe(0);
    expect(query.listCreators({page:1,limit:50,query:'Old Alpha'}).items[0]?.id).toBe(creator.id);
    expect(query.getCreatorDetail(creator.id)?.sources.some(s=>s.source==='hentaiclub')).toBe(true);
    expect(rows('archive_catalog_creator_sources')+rows('archive_catalog_creator_aliases')).toBe(before);
  });
  it('filters creators cleanly by hasSource without depending on legacy metadata_tasks', () => {
    const untouched=service.create({name:'Unchecked'});
    const absent=service.create({name:'Not found'});
    const sourced=service.create({name:'With source'});
    seedSource(sourced.id,'With source');
    const before=rows('archive_catalog_creator_sources');
    expect(query.listCreators({page:1,limit:50,hasSource:'no'}).items.map(c=>c.id).sort((a,b)=>a-b)).toEqual([untouched.id, absent.id].sort((a,b)=>a-b));
    expect(query.listCreators({page:1,limit:50,hasSource:'yes'}).items.map(c=>c.id)).toEqual([sourced.id]);
    expect(rows('archive_catalog_creator_sources')).toBe(before);
  });
  it('creates stable manual IDs without files or tasks and persists nullable independent fields', () => {
    const creator=service.create({name:'  Ａlice  ',preference:'kept',rating:null});
    expect(creator).toMatchObject({name:'Alice',preference:'kept',rating:null,isActive:true,seedSource:'manual'});
    expect(creator.seedSourceCreatorId).toMatch(/^manual:[a-f0-9-]{36}$/);
    expect(creator.aliases).toHaveLength(0);
    for(const table of ['archive_catalog_download_tasks','archive_catalog_metadata_tasks','local_ingest_jobs','folders']) expect(rows(table)).toBe('[]');
    expect(service.update(creator.id,{preference:null,rating:'R18'})).toMatchObject({id:creator.id,preference:null,rating:'R18',seedSourceCreatorId:creator.seedSourceCreatorId});
  });
  it('rejects extra fields, blank names, invalid values and missing entities', () => {
    for (const input of [{name:' '},{name:'_'},{name:'A',rating:'R20'},{name:'A',preference:'disliked'},{name:'A',id:9}]) expect(()=>service.create(input)).toThrow();
    const creator=service.create({name:'A'});
    for(const input of [{},{isActive:false},{seedSource:'costuan'},{id:7},{rating:'r18'}]) expect(()=>service.update(creator.id,input)).toThrow();
    expect(()=>service.update(999,{rating:null})).toThrow('博主不存在');
  });
  it('requires explicit confirmation for colliding normalized names and aliases, never merges', () => {
    const a=service.create({name:'Alice-X',aliases:['ＡＬＩＣＥ y','alice_y']});
    expect(a.aliases).toHaveLength(1);
    expect(()=>service.create({name:'alice_x'})).toThrow('名称或别名');
    const b=service.create({name:'alice_x',confirmDistinct:true});
    expect(a.id).not.toBe(b.id);
    expect(()=>service.addAlias(b.id,{alias:'Alice y'})).toThrow('名称或别名');
    expect(query.listCreators({page:1,limit:50,query:'Alice y'}).total).toBe(1);
  });
  it('preserves source and historical aliases on rename and allows only manual alias removal', () => {
    const creator=service.create({name:'Original'}); seedSource(creator.id,'Original');
    const before=rows('archive_catalog_creator_sources');
    const result=service.update(creator.id,{name:'Renamed'});
    expect(result.aliases).toEqual(expect.arrayContaining([expect.objectContaining({alias:'Original',source:'manual-history',editable:false})]));
    expect(rows('archive_catalog_creator_sources')).toBe(before);
    expect(()=>service.deleteAlias(creator.id,result.aliases.find(a=>a.source==='costuan')!.id)).toThrow('只读');
    const added=service.addAlias(creator.id,{alias:'Temporary'});
    expect(service.deleteAlias(creator.id,added.aliases.find(a=>a.alias==='Temporary')!.id).aliases.some(a=>a.alias==='Temporary')).toBe(false);
    expect(query.listCreators({page:1,limit:50,query:'Original'}).items[0].id).toBe(creator.id);
  });
  it('searches and detects collisions through the canonical row without a manual alias', () => {
    const creator = service.create({ name: 'Canonical Person' });
    expect(db.prepare('SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=?').all(creator.id)).toEqual([]);
    expect(query.listCreators({ page: 1, limit: 50, query: 'Canonical Person' }).items.map(c => c.id)).toEqual([creator.id]);
    expect(() => service.create({ name: 'canonical_person' })).toThrow('名称或别名');
    const other = service.create({ name: 'Other person' });
    expect(() => service.addAlias(other.id, { alias: 'Canonical Person' })).toThrow('名称或别名');
  });
  it.each(['alice-x', 'Alice_X'])('filters only exact canonical aliases during create and preserves the variant %s', variant => {
    const creator = service.create({ name: 'Alice-X', aliases: [' Ａlice-X ', variant] });
    expect(db.prepare('SELECT alias,source FROM archive_catalog_creator_aliases WHERE creator_id=?').all(creator.id))
      .toEqual([{ alias: variant, source: 'manual' }]);
    expect(() => service.addAlias(creator.id, { alias: ' Ａlice-X ' }))
      .toThrow(expect.objectContaining({ status: 400, code: 'ALIAS_EQUALS_CANONICAL_NAME' }));
  });
  it('allows an explicit case variant through addAlias and does not regenerate canonical aliases on rename', () => {
    const creator = service.create({ name: 'Original' });
    service.addAlias(creator.id, { alias: 'original' });
    service.addAlias(creator.id, { alias: 'Changed' });
    service.update(creator.id, { name: 'Changed' });
    expect(db.prepare('SELECT alias,source FROM archive_catalog_creator_aliases WHERE creator_id=? ORDER BY source,alias').all(creator.id))
      .toEqual([{ alias: 'original', source: 'manual' }, { alias: 'Original', source: 'manual-history' }]);
    service.update(creator.id, { name: 'Original' });
    expect(db.prepare("SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=? AND source='manual'").all(creator.id))
      .toEqual([{ alias: 'original' }]);
    expect(db.prepare("SELECT alias FROM archive_catalog_creator_aliases WHERE creator_id=? AND source='manual-history' ORDER BY alias").all(creator.id))
      .toEqual([{ alias: 'Changed' }, { alias: 'Original' }]);
  });
  it('preserves all existing task rows on deactivate and restore', () => {
    const creator=service.create({name:'A'});
    const { sourceWorkId }=seedSource(creator.id,'A');
    db.prepare(`INSERT INTO archive_catalog_download_tasks(source_work_id,provider,target_root,target_relative_directory,target_filename,status) VALUES(?,'baidu','T:/inbox','A','001.7z','pending')`).run(sourceWorkId);
    db.prepare(`INSERT INTO archive_catalog_metadata_tasks(creator_id,source,status) VALUES(?,'costuan','pending')`).run(creator.id);
    const beforeTasks=rows('archive_catalog_download_tasks'),beforeMetadata=rows('archive_catalog_metadata_tasks');
    expect(()=>service.setActive(creator.id,false,{})).toThrow();
    service.setActive(creator.id,false,{confirm:true});
    expect(query.listCreators({page:1,limit:50}).total).toBe(0);
    expect(query.listCreators({page:1,limit:50,active:'inactive'}).total).toBe(1);
    service.setActive(creator.id,true,{confirm:true});
    expect(rows('archive_catalog_download_tasks')).toBe(beforeTasks);
    expect(rows('archive_catalog_metadata_tasks')).toBe(beforeMetadata);
    expect(rows('local_ingest_jobs')).toBe('[]');
  });
  it('bridges only full paths, with Windows normalization, no same-name fallback', () => {
    const c=service.create({name:'A'});const f=folder('Different title','A');local(c.id,'A','g:\\GALLERY\\A\\');
    const bridge=new LocalCreatorFolderBridgeService(db);
    expect(bridge.backfill('G:/gallery')[0]).toMatchObject({status:'exact',galleryFolderId:f});
    expect(normalizedAbsoluteCreatorPath('G:/gallery/dir/../A/')).toBe('g:/gallery/a');
    expect(normalizedAbsoluteCreatorPath('G:relative','G:/gallery')).toBeNull();
    expect(normalizedAbsoluteCreatorPath('relative')).toBeNull();
    folder('Same basename elsewhere','other/A');local(c.id,'missing','G:/gallery/missing/A');
    expect(bridge.backfill('G:/gallery')[1].status).toBe('missing');
    expect(bridge.backfill('G:/gallery')[0].galleryFolderId).toBe(f);
  });
  it('reports ambiguous and conflicting exact paths instead of overwriting', () => {
    const c=service.create({name:'A'});folder('A1','A');folder('A2','a');local(c.id,'A');
    expect(new LocalCreatorFolderBridgeService(db).backfill('G:/gallery')[0].status).toBe('ambiguous');
    db.exec('DELETE FROM folders WHERE slug=\'A2\'');local(c.id,'A-other','G:/gallery/A');
    expect(new LocalCreatorFolderBridgeService(db).backfill('G:/gallery').every(r=>r.status==='conflict')).toBe(true);
  });
  it('links multiple folders to one creator, unlinks without child deletion and enforces one owner', () => {
    const c=service.create({name:'A'}),b=service.create({name:'B'});const f=folder('Unknown'),f2=folder('Other');
    expect(()=>service.updateFolderRating(f,{contentRating:'R18'})).toThrow('先在博主库关联');
    service.linkFolder(f,{creatorId:c.id});service.linkFolder(f2,{creatorId:c.id});
    expect(query.getCreatorDetail(c.id)?.localFolders).toHaveLength(2);
    expect(()=>service.linkFolder(f,{creatorId:b.id})).toThrow('已关联');
    expect(service.updateFolderRating(f,{contentRating:'R18'}).rating).toBe('R18');
    service.unlinkFolder(f,{confirm:true});
    expect(query.getCreatorDetail(c.id)?.unlinkedLocalFolders.map(f=>f.id)).toContain(f);
    expect(db.prepare('SELECT count(*) AS count FROM folders').get()).toEqual({count:2});
    service.linkFolder(f,{creatorId:c.id});
    expect(rows('creator_rating_sources')).toBe('[]');
  });
  it('promotes only consistent legacy manual values and does not reapply after canonical edit', () => {
    const c=service.create({name:'A',rating:'R15'});const f=folder('A');local(c.id,'A');
    db.prepare(`INSERT INTO creator_rating_sources(folder_id,source,source_creator_id,source_display_name,rating,is_manual) VALUES(?,'manual','local','A','R18',1)`).run(f);
    expect(completeManagedCreatorMigration(db,'G:/gallery')).toMatchObject({completed:true,promotedCreators:1});
    expect(query.getCreatorDetail(c.id)?.rating).toBe('R18');service.update(c.id,{rating:null});
    completeManagedCreatorMigration(db,'G:/gallery');expect(query.getCreatorDetail(c.id)?.rating).toBeNull();
    expect(db.prepare('SELECT count(*) AS count FROM creator_rating_sources').get()).toEqual({count:1});
  });
  it('rejects out-of-root folder paths even when an existing catalog row matches', () => {
    const c = service.create({name:'A'});
    const f = folder('Outside','G:/elsewhere/A');
    local(c.id,'Outside','G:/elsewhere/A');
    expect(() => service.linkFolder(f,{creatorId:c.id})).toThrow('正式图库根目录内');
    expect(db.prepare('SELECT gallery_folder_id FROM archive_catalog_local_creator_folders').get()).toEqual({gallery_folder_id:null});
  });
  it('fails closed on conflicting legacy manual ratings and keeps unlinked legacy values', () => {
    const c=service.create({name:'A',rating:'R15'});const f=folder('A'),other=folder('No link');local(c.id,'A');
    for(const [source,rating] of [['one','R18'],['two','R15']]) db.prepare(`INSERT INTO creator_rating_sources(folder_id,source,source_creator_id,source_display_name,rating,is_manual) VALUES(?,?,'local','A',?,1)`).run(f,source,rating);
    db.prepare(`INSERT INTO creator_rating_sources(folder_id,source,source_creator_id,source_display_name,rating,is_manual) VALUES(?,'manual','local','B','R18',1)`).run(other);
    expect(()=>completeManagedCreatorMigration(db,'G:/gallery')).toThrow('MANAGED_CREATOR_MIGRATION_CONFLICT');
    expect(query.getCreatorDetail(c.id)?.rating).toBe('R15');expect(rows('creator_rating_sources')).not.toBe('[]');
  });
  it('supports all filters and bounded roster pages', () => {
    for(let i=0;i<53;i++)service.create({name:`A${i}`,preference:i%2?'liked':null,rating:i%2?'R18':null});
    expect(query.listCreators({page:1,limit:50}).items).toHaveLength(50);
    expect(query.listCreators({page:2,limit:50}).items).toHaveLength(3);
    expect(query.listCreators({page:1,limit:50,preference:'unset',rating:'unclassified',hasLocal:'no',hasSource:'no'}).total).toBe(27);
  });
  it('does not promote non-manual legacy ratings over canonical metadata', () => {
    const c=service.create({name:'A',rating:'R15'}), f=folder('A');local(c.id,'A');
    db.prepare(`INSERT INTO creator_rating_sources(folder_id,source,source_creator_id,source_display_name,rating,is_manual)
      VALUES(?,'old-platform','old','A','R18',0)`).run(f);
    expect(completeManagedCreatorMigration(db,'G:/gallery')).toMatchObject({completed:true,promotedCreators:0});
    expect(query.getCreatorDetail(c.id)?.rating).toBe('R15');
    expect(db.prepare('SELECT rating FROM creator_rating_sources').get()).toEqual({rating:'R18'});
  });
});
