const router = require('express').Router();
const { requireRole, actorOf } = require('../middleware/auth');
const { asyncHandler } = require('../middleware/error');
const service = require('../services/staffPeriodAlterationService');

router.get(
  '/',
  requireRole('admin', 'hod', 'faculty'),
  asyncHandler(async (req, res) => {
    const data = await service.listAlterations({ user: req.user, query: req.query });
    return res.json({ success: true, message: 'Operation successful', data });
  })
);

router.get(
  '/options',
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    const data = await service.optionsFor({ user: req.user, query: req.query });
    return res.json({ success: true, message: 'Operation successful', data });
  })
);

router.post(
  '/',
  requireRole('admin', 'hod'),
  asyncHandler(async (req, res) => {
    const data = await service.createAlteration({ input: req.body, user: req.user, actor: actorOf(req) });
    return res.status(201).json({ success: true, message: 'Period alteration saved', data });
  })
);

module.exports = router;
