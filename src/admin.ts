import Fastify from 'fastify'
import {auth} from './auth.js'
import {pool} from './db.js'
import {redis} from './geo.js'
const app=Fastify()
await auth(app)
const {rows}=await pool.query("INSERT INTO actors(role,lat,lng) VALUES('admin',0,0) RETURNING id")
console.log(app.jwt.sign({sub:rows[0].id,role:'ADMIN'}))
await app.close()
redis.disconnect()
await pool.end()
