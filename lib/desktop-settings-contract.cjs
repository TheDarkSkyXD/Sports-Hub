const {z}=require('zod');

const SettingsTabSchema=z.enum(['general','playback','sources','updates','privacy']);
const QualitySchema=z.enum(['auto','best','2160','1440','1080','720','480','360']);
const TeamMarkSchema=z.object({abbreviation:z.string().max(40),logo:z.string().max(2048).optional()}).strict();
const SettingsSnapshotSchema=z.object({
  tab:SettingsTabSchema,spoilers:z.boolean(),showGameDayHeader:z.boolean(),volume:z.number().int().min(0).max(100),defaultQuality:QualitySchema,
  retention:z.object({minutes:z.number().int().min(5).max(10080),available:z.boolean()}).strict(),
  selected:z.array(z.string().max(100)).max(4),
  games:z.array(z.object({id:z.string().max(100),
    league:z.enum(['nfl','ncaaf','nba','wnba','nhl','mlb','f1','nascar-cup','nascar-truck','motogp','motorsport','ufc','boxing','wwe','tna','aew','wrestling']),
    status:z.enum(['pre','in','post','unknown']),home:TeamMarkSchema.optional(),away:TeamMarkSchema.optional(),
  }).strict()).max(4096),
}).strict();
const SettingsActionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('close')}).strict(),
  z.object({kind:z.literal('set-tab'),tab:SettingsTabSchema}).strict(),
  z.object({kind:z.literal('set-spoilers'),value:z.boolean()}).strict(),
  z.object({kind:z.literal('set-header'),value:z.boolean()}).strict(),
  z.object({kind:z.literal('set-volume'),volume:z.number().int().min(0).max(100)}).strict(),
  z.object({kind:z.literal('set-quality'),quality:QualitySchema}).strict(),
  z.object({kind:z.literal('set-retention'),minutes:z.number().int().min(5).max(10080)}).strict(),
  z.object({kind:z.literal('watch-feed'),gameId:z.string().min(1).max(100),candidateId:z.string().min(1).max(100)}).strict(),
  z.object({kind:z.literal('reset')}).strict(),
]);
const SettingsResultSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('applied')}).strict(),
  z.object({kind:z.literal('failed'),message:z.string().max(300)}).strict(),
]);
const SettingsEnvelopeSchema=z.object({binding:z.string().uuid(),settings:SettingsSnapshotSchema}).strict();
const SettingsRequestSchema=z.object({id:z.string().uuid(),binding:z.string().uuid(),action:SettingsActionSchema}).strict();
const SettingsReplySchema=z.object({id:z.string().uuid(),binding:z.string().uuid(),result:SettingsResultSchema}).strict();
const SettingsDispatchSchema=z.object({binding:z.string().uuid(),action:SettingsActionSchema}).strict();

const SettingsHostEventSchema=z.union([SettingsRequestSchema,z.object({kind:z.enum(['unavailable','closed'])}).strict()]);

module.exports={SettingsTabSchema,SettingsSnapshotSchema,SettingsActionSchema,SettingsEnvelopeSchema,SettingsRequestSchema,SettingsReplySchema,SettingsDispatchSchema,SettingsHostEventSchema};
