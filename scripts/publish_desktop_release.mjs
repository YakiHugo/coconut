/** Publish only this main run's verified development desktop artifacts. No credentials are read here. */
import {readFile,readdir,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
async function tagCommit(github,repo,tag){
 let object;
 try{object=(await github.rest.git.getRef({...repo,ref:'tags/'+tag})).data.object;}catch(error){if(error.status===404)return null;throw error;}
 for(let depth=0;depth<8;depth++){
  if(object?.type==='commit'&&/^[a-f0-9]{40}$/.test(object.sha))return object.sha;
  if(object?.type!=='tag'||!/^[a-f0-9]{40}$/.test(object.sha))throw new Error('Release tag is not a supported commit reference');
  object=(await github.rest.git.getTag({...repo,tag_sha:object.sha})).data.object;
 }
 throw new Error('Release tag nesting exceeds the verification limit');
}
export async function publishDesktopRelease({github,context,core,directory='release-assets',version}){
 if(context.eventName!=='push'||context.ref!=='refs/heads/main'||!/^[a-f0-9]{40}$/.test(context.sha))throw new Error('Releases require an exact main push commit');
 if(!/^\d+\.\d+\.\d+$/.test(version))throw new Error('Invalid release version');
 // The publish job needs this run's gate and downloads only this run's ZIPs.
 const repo=context.repo;
 const latest=await github.rest.repos.getBranch({...repo,branch:'main'});
 if(latest.data.commit.sha!==context.sha){core.notice('Main advanced; only the newer verified build may publish');return null;}
 const names=['arm64','x64'].map(arch=>`Coconut-${version}-${arch}-unsigned.zip`);
 const entries=await readdir(directory);
 if(entries.length!==2||names.some(name=>!entries.includes(name)))throw new Error('Expected exactly the two current-run desktop ZIPs');
 const assets=[];
 for(const name of names){const bytes=await readFile(path.join(directory,name));if(!bytes.length)throw new Error('Empty build artifact');assets.push({name,bytes,digest:'sha256:'+sha256(bytes)});}
 const sums=assets.map(asset=>asset.digest.slice(7)+'  '+asset.name).join('\n')+'\n';
 const checksum={name:'SHA256SUMS.txt',bytes:Buffer.from(sums),digest:'sha256:'+sha256(Buffer.from(sums))};assets.push(checksum);
 await writeFile(path.join(directory,checksum.name),checksum.bytes);
 const tag='v'+version;
 let release;
 try{release=(await github.rest.repos.getReleaseByTag({...repo,tag})).data;}
 catch(error){if(error.status!==404)throw error;}
 // The tag endpoint can omit unpublished drafts. Authenticated listing is
 // needed to resume a prior upload safely rather than create another draft.
 if(!release){
  const matches=[];
  for(let page=1;page<=10;page++){
   const {data}=await github.rest.repos.listReleases({...repo,per_page:100,page});
   matches.push(...data.filter(item=>item.tag_name===tag));
   if(data.length<100)break;
   if(page===10)throw new Error('Release history exceeds the safe lookup limit; nothing was created');
  }
  if(matches.length>1)throw new Error('Multiple release drafts share this tag; nothing was changed');
  release=matches[0];
 }
 if(release&&!release.draft){core.notice('This version is already published; no published assets were changed');return null;}
 if(release&&release.target_commitish!==context.sha)throw new Error('This draft version belongs to another commit; nothing was overwritten');
 let tagged=await tagCommit(github,repo,tag);
 if(tagged&&tagged!==context.sha)throw new Error('Release tag points to another commit; nothing was published');
 if(!tagged){
  try{await github.rest.git.createRef({...repo,ref:'refs/tags/'+tag,sha:context.sha});}catch(error){if(error.status!==422)throw error;}
  tagged=await tagCommit(github,repo,tag);
  if(tagged!==context.sha)throw new Error('Could not reserve the exact verified release tag');
 }
 if(!release)release=(await github.rest.repos.createRelease({...repo,tag_name:tag,target_commitish:context.sha,name:`Coconut ${version} · ad-hoc developer build`,draft:true,prerelease:true,
  body:`Ad-hoc signed macOS development builds for Apple Silicon (arm64) and Intel (x64).

[Verified source commit](https://github.com/${repo.owner}/${repo.repo}/tree/${context.sha})

Development signatures have no Developer ID or notarization and do not establish Gatekeeper trust. Do not bypass an OS security warning. Verify the published tag, both ZIPs and SHA256SUMS.txt against the source commit.

Before upgrading, export and verify a complete library JSON backup. Keep the original backup and your media separately. Backups omit media, account credentials and unsubmitted drafts. If saving fails, export and verify all unsaved documents and retain drafts before closing. A download alone does not confirm that the library was saved.

Older readers may reject the entire library. Version 0.7.6 rejects exact_excerpts v2 bilingual records, including those inside reading collections. Version 0.6.0 cannot read later IndexedDB edits. Do not clear storage to make an older reader open it.

AI requests require explicit consent and may consume subscription quota. Changing the display does not cancel an existing task. Requests already sent cannot be recalled.

Publication requires this commit's offline regression, browser, container and native macOS checks, including strict signature and resource verification of the exact ZIPs. These checks do not establish public platform availability, real-account inference quality or upgrade behavior on your own Mac.`})).data;
 const existing=(await github.rest.repos.listReleaseAssets({...repo,release_id:release.id,per_page:100})).data;
 if(existing.some(item=>!assets.some(asset=>asset.name===item.name))||new Set(existing.map(item=>item.name)).size!==existing.length)throw new Error('Draft contains unexpected assets; it was not published');
 for(const uploaded of existing){const asset=assets.find(item=>item.name===uploaded.name);if(uploaded.digest!==asset.digest||uploaded.size!==asset.bytes.length)throw new Error('Existing draft asset differs; nothing was overwritten');}
 for(const asset of assets){
  let uploaded=existing.find(item=>item.name===asset.name);
  if(uploaded&&(uploaded.digest!==asset.digest||uploaded.size!==asset.bytes.length))throw new Error('Existing release asset differs; nothing was overwritten');
  if(!uploaded)uploaded=(await github.rest.repos.uploadReleaseAsset({...repo,release_id:release.id,name:asset.name,data:asset.bytes,
   headers:{'content-type':asset.name.endsWith('.zip')?'application/zip':'text/plain','content-length':asset.bytes.length}})).data;
  if(uploaded.digest!==asset.digest||uploaded.size!==asset.bytes.length)throw new Error('Uploaded asset checksum or size could not be verified; release remains draft');
 }
 if((await github.rest.repos.getBranch({...repo,branch:'main'})).data.commit.sha!==context.sha){core.notice('Main advanced during upload; release remains draft');return null;}
 if(await tagCommit(github,repo,tag)!==context.sha)throw new Error('Release tag changed during upload; release remains draft');
 if(release.draft)release=(await github.rest.repos.updateRelease({...repo,release_id:release.id,draft:false,prerelease:true})).data;
 core.setOutput('release_url',release.html_url);core.info('Published verified unsigned developer release: '+release.html_url);
 return release;
}
