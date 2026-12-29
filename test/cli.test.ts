import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('../cli/main.ts',import.meta.url))
test('Optique rejects malformed work requests before connecting to GitHub',()=>{
  for(const args of [['mcp','other.ts'],['gate','org/repo','0'],['train','org/repo','--if-approved','-3'],['swarm','org/repo','--limit','65']]){
    const result=spawnSync(process.execPath,[cli,...args],{encoding:'utf8'})
    assert.notEqual(result.status,0)
    assert.equal(result.stdout,'')
  }
})
test('the CLI starts the real MCP transport from outside the checkout',async t=>{
  const client=new Client({name:'bakery-cli-test',version:'1'})
  t.after(()=>client.close())
  await client.connect(new StdioClientTransport({command:process.execPath,args:[cli,'mcp'],cwd:process.env.HOME}))
  const {tools}=await client.listTools()
  assert.ok(tools.find(t=>t.name==='bakery_train')?.annotations.readOnlyHint)
  assert.ok(tools.find(t=>t.name==='bakery_claim')?.annotations.readOnlyHint===false)
})

test('both MCP launch modes are idempotent and never replace a conflicting command', async t => {
  const {config}=await import('../setup.ts')
  const {mkdtempSync,writeFileSync,rmSync}=await import('node:fs')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const dir=mkdtempSync(join(tmpdir(),'bakery-agents-'))
  const saved=process.env.CLAUDE_CONFIG_DIR
  const entry=config.mcpServers.bakery
  const original={...entry}
  process.env.CLAUDE_CONFIG_DIR=dir
  t.after(()=>{
    Object.assign(entry,original)
    if(saved===undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR=saved
    rmSync(dir,{recursive:true,force:true})
  })
  const {mcpStatus,setupMcp}=await import('../integrations.ts')
  for(const args of [['mcp'],[cli,'mcp']]){
    entry.args=args
    writeFileSync(join(dir,'.claude.json'),JSON.stringify(config))
    assert.equal(await mcpStatus('claude'),'configured')
    assert.equal(await setupMcp('claude'),'configured')
    entry.args=[...args,'extra']
    assert.equal(await setupMcp('claude'),'conflict')
  }
})
