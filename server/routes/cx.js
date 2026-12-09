// Cancelled/Expired Connection Campaign API (see server/cx-connect.js).
import { Router } from 'express'
import db from '../database.js'
import { enrollClient, enrollList, pauseCampaign, resumeCampaign, removeFromCampaign, campaignState, campaignStats, cxEnabled, previewNext } from '../cx-connect.js'

const router = Router()

router.get('/stats', (_req, res) => { try { res.json(campaignStats()) } catch (e) { res.status(500).json({ error: e.message }) } })

// Dry run: the exact next texts the campaign would send (nothing is sent or written).
router.get('/preview', async (req, res) => {
  try { res.json(await previewNext(req.query.limit)) } catch (e) { res.status(500).json({ error: e.message }) }
})

// Master switch. OFF by default; enabling it is a deliberate action.
router.post('/toggle', (req, res) => {
  try {
    const on = req.body?.enabled ? '1' : '0'
    db.setSetting('cx_campaign_enabled', on)
    res.json({ ok: true, enabled: on === '1' })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Bulk enroll the Cancelled/Expired saved list (each lead eligibility-checked).
router.post('/enroll-list', async (_req, res) => {
  try { res.json(await enrollList()) } catch (e) { res.status(500).json({ error: e.message }) }
})

router.get('/:clientId', (req, res) => {
  try { res.json({ ...campaignState(Number(req.params.clientId)), enabled: cxEnabled() }) } catch (e) { res.status(500).json({ error: e.message }) }
})
// Manual enroll (and resume) are deliberate human actions — a person just fixed a
// number or decided to work this lead, so the first text should go out NOW rather
// than waiting up to 15 minutes for the next scheduled sweep (John, 2026-09-22).
// The sweep itself still gates everything: master switch, weekday 9AM-4PM CT
// window, per-send eligibility, and the 1-2.5 min trickle between leads.
function kickSweep() {
  import('../cx-connect.js').then(m => m.runCxSweep()).catch(e => console.error('[cx] manual kick:', e.message))
}
router.post('/:clientId/enroll', async (req, res) => {
  try {
    const r = await enrollClient(Number(req.params.clientId), req.user?.email || 'manual',
      { manual: true, override: req.body?.override === true || req.query.override === '1' })
    if (r?.ok) kickSweep()
    res.json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})
router.post('/:clientId/pause', (req, res) => {
  try { res.json({ ok: true, state: pauseCampaign(Number(req.params.clientId)) }) } catch (e) { res.status(500).json({ error: e.message }) }
})
router.post('/:clientId/resume', async (req, res) => {
  try {
    const r = await resumeCampaign(Number(req.params.clientId), { override: req.body?.override === true || req.query.override === '1' })
    if (r?.ok) kickSweep()
    res.json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// Start over: back to text #1 (the intro), e.g. after a phone number is corrected.
router.post('/:clientId/restart', async (req, res) => {
  try {
    const r = await resumeCampaign(Number(req.params.clientId), { restart: true, override: req.body?.override === true || req.query.override === '1' })
    if (r?.ok) kickSweep()
    res.json(r)
  } catch (e) { res.status(500).json({ error: e.message }) }
})
router.post('/:clientId/remove', (req, res) => {
  try { res.json(removeFromCampaign(Number(req.params.clientId))) } catch (e) { res.status(500).json({ error: e.message }) }
})

export default router
