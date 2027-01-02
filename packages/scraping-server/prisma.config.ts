import { defineConfig as ormConfig } from '@prisma/orm-sqlite/config'
import { definePrismaConfig } from 'prisma/config'

export default definePrismaConfig({
  orm: ormConfig({
    contract: './prisma/contract.prisma',
    db: { connection: './deterministic.sqlite' },
  }),
})
