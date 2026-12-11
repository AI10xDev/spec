import "./retirement-guard"
import { test, expect, type Page, type Route } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { MaintenanceView } from "../src/performance-placeholder"
let server: ViteDevServer; let url: string
test.beforeAll(async () => { server = await createServer({server:{host:"127.0.0.1",port:0}}); await server.listen(); url=server.resolvedUrls!.local[0] })
test.afterAll(async () => { await server?.close() })
async function fixture(page: Page, holdDraft = false) {
  let view: MaintenanceView = {session:null,source:"fixture:/source",publication:"per_milestone_review",usage:null}
  const writes: { path: string; body: any }[] = []; const held: Route[] = []
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/maintenance/sessions") return route.fulfill({json:view})
    if (path.startsWith("/api/maintenance/recursive/")) {
      const body=route.request().postDataJSON(); writes.push({path,body})
      if (path.endsWith("/draft")) {
        if (holdDraft) { held.push(route); return }
        view.session={id:"session-fixture",version:1,name:body.name,revision:body.revision,bug_review:false,performance_review:false,interval_seconds:900,next_at:0,status:"draft",reason:"",cycle:null,last_run:null,report:null,
          batch:{id:body.id,status:"draft",head:"b".repeat(40),scope:body.scope,author_name:body.author_name,author_email:body.author_email,reserved:0,completed:0,deadline:0,clean_sweeps:0,ledger_revision:0,binding:{task:{base:"b".repeat(40)}},feedback:[],coverage:[],hypotheses:[]}}
      } else if (path.endsWith("/approve")) {
        view.session!.batch!.status="running"; view.session!.version++; view.session!.bug_review=true
      } else if (path.endsWith("/feedback")) {
        view.session!.batch!.feedback.push({id:body.message_id,text:body.text,consumed:false}); view.session!.version++
      } else if (path.endsWith("/cancel") && view.session) {
        view.session.batch!.status="cancelled"; view.session.bug_review=false; view.session.version++
      }
      return route.fulfill({json:view})
    }
    if (path === "/api/config") return route.fulfill({json:{execution:false,chat:false,completion:false}})
    if (path === "/api/files") return route.fulfill({json:["a.md","b.md"].map(name=>({name,bytes:5,modified:0}))})
    if (path === "/api/queued-builds") return route.fulfill({json:[]})
    if (path.endsWith("/run")) return route.fulfill({json:null})
    if (path.startsWith("/api/files/")) return route.fulfill({json:{name:decodeURIComponent(path.split("/").at(-1)!),revision:"a".repeat(64),content:"Saved spec\n"}})
    throw new Error(`Unexpected ${path}`)
  })
  await page.goto(`${url}#token=recursive-fixture`)
  await page.getByRole("tabpanel").getByRole("button",{name:/a.md/}).click()
  await page.getByRole("button",{name:"Performance",exact:true}).click()
  const dialog=page.getByRole("dialog",{name:"Recursive performance"})
  return {dialog,writes,held}
}
test("captures focus once, reviews exact batch, explicit approval and durable feedback are distinct",async({page})=>{
  const {dialog,writes}=await fixture(page)
  await expect(dialog).toContainText("a.md"); expect(writes).toHaveLength(0)
  await page.getByRole("tabpanel").getByRole("button",{name:/b.md/}).click()
  await expect(dialog).toContainText("a.md")
  await dialog.getByLabel("Commit author name",{exact:true}).fill("Fixture")
  await dialog.getByLabel("Commit author email",{exact:true}).fill("fixture@example.invalid")
  await dialog.getByRole("button",{name:"Review recursive batch"}).click()
  await expect(dialog.getByRole("button",{name:"Approve & run"})).toBeEnabled()
  expect(writes).toHaveLength(1); expect(writes[0].body.name).toBe("a.md")
  await dialog.getByRole("button",{name:"Approve & run"}).click()
  await expect(dialog).toContainText("Batch: running"); expect(writes).toHaveLength(2)
  await dialog.getByLabel("Recursive feedback",{exact:true}).fill("Verify boundary cases; no scope expansion.")
  await dialog.getByRole("button",{name:"Send feedback"}).click()
  await expect(dialog).toContainText("persisted; awaiting boundary")
  expect(writes).toHaveLength(3)
  expect(writes[2].body.id).toBe(writes[0].body.id)
  await dialog.getByRole("button",{name:"Cancel recursive batch"}).click()
  await expect(dialog).toContainText("Batch: cancelled")
  expect(writes).toHaveLength(4)
})
test("Cancel remains usable while the initial draft response is hung",async({page})=>{
  const {dialog,writes,held}=await fixture(page,true)
  await dialog.getByLabel("Commit author name",{exact:true}).fill("Fixture")
  await dialog.getByLabel("Commit author email",{exact:true}).fill("fixture@example.invalid")
  await dialog.getByRole("button",{name:"Review recursive batch"}).click()
  await expect.poll(()=>held.length).toBe(1)
  await expect(dialog.getByRole("button",{name:"Cancel recursive batch"})).toBeEnabled()
  await dialog.getByRole("button",{name:"Cancel recursive batch"}).click()
  await expect.poll(()=>writes.length).toBe(2)
  expect(writes[1].body.id).toBe(writes[0].body.id)
  expect(writes[1].path).toMatch(/cancel$/)
  await expect(dialog.getByRole("button",{name:"Review recursive batch"})).toBeEnabled()
  await held[0].fulfill({json:{session:null,source:"STALE",publication:"none",usage:null}}).catch(()=>{})
  await expect(dialog).not.toContainText("STALE")
  expect(writes).toHaveLength(2)
})
test("dirty captured text blocks drafting and is never uploaded",async({page})=>{
  const {dialog,writes}=await fixture(page)
  await page.getByRole("textbox",{name:"Edit a.md",exact:true}).fill("Unsaved private draft")
  await dialog.getByLabel("Commit author name",{exact:true}).fill("Fixture")
  await dialog.getByLabel("Commit author email",{exact:true}).fill("fixture@example.invalid")
  await expect(dialog.getByRole("button",{name:"Review recursive batch"})).toBeDisabled()
  await expect(dialog).toContainText("Save the captured spec")
  expect(writes).toHaveLength(0)
})
