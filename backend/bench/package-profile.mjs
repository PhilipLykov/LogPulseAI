// npm run build first. Package the same implementation used by Settings for
// execution on a pre-upgrade server. No credentials, .env files or log data.
import {readFileSync} from 'node:fs';
const body=readFileSync(new URL('../dist/modules/llm/modelProfiles.js',import.meta.url),'utf8');
if(!body.includes('export async function activateModelProfile') ||
   body.split('\n').some(l=>l.startsWith('import ') && !l.includes("'node:crypto'"))){
  throw new Error('Unexpected profile dependencies. Review the deployment helper.');
}
process.stdout.write(body.replace(/^\/\/# sourceMappingURL=.*$/gm,'')+String.raw`
const apply = process.argv[2] === '--apply';
const replaceAssignments = apply && process.argv[3] === '--replace-task-models';
if (!apply && process.argv[2] !== '--check') {
  console.error('Expected --check (catalog only) or --apply');
  process.exitCode=2;
} else {
  const {getDb,closeDb}=await import('./dist/db/index.js');
  try {
    const db=getDb();
    const chosen=await activateModelProfile(db,RECOMMENDED_PROFILE,{actor:'LogPulse profile CLI'},
      {onlyLegacy:!replaceAssignments,checkOnly:!apply});
    if (apply) {
      const receipt=await db('audit_log').where({actor:'LogPulse profile CLI',action:'ai_config_update'})
        .orderBy('at','desc').first('details');
      const values=receipt?.details?.previous;
      if (values) {
        const names={};
        for (const field of ['model','scoring_model','meta_model','rag_model']) {
          const v=values[field];
          names[field]=!v?'inherit':/^(?:openai\/)?(?:gpt-|o[1-4](?:-|$))[a-z0-9._-]{0,60}$/i.test(v)?v:'custom';
        }
        console.log(JSON.stringify({previous:names}));
      }
      const rows = await db('app_config').whereIn('key',['openai_model','task_model_config','openai_reasoning_effort'])
        .select('key','value');
      const s=Object.fromEntries(rows.map(r=>[r.key,r.value]));
      const t=typeof s.task_model_config==='string'?JSON.parse(s.task_model_config):s.task_model_config;
      if (s.openai_model!==chosen.model || s.openai_reasoning_effort!=='auto' ||
          (t.scoring_model||s.openai_model)!==chosen.scoring_model ||
          (t.meta_model||s.openai_model)!==chosen.meta_model ||
          (t.rag_model||s.openai_model)!==chosen.rag_model) {
        throw new ProfileError(409,'Settings changed after commit. Verify the dashboard.');
      }
    }
    console.log(JSON.stringify({catalog:'listed',saved:apply,profile:chosen.id,events:chosen.scoring_model,
      windows:chosen.meta_model,questions:chosen.rag_model,discovery:chosen.model}));
  } catch(error) {
    console.error(error instanceof ProfileError ? error.message : 'Could not verify or save profile. Check the database and application status.');
    process.exitCode=1;
  } finally {
    await closeDb();
  }
}
`);
