import { MongoClient, ServerApiVersion } from 'mongodb';

let client = null;
let db = null;

/**
 * Connects to MongoDB Atlas using the native MongoDB driver and caches the connection.
 * @returns {Promise<import('mongodb').Db>} Connected MongoDB database instance
 */
async function connectDB() {
  if (db) return db;

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || 'pixelmart';

  if (!uri || uri.includes('<username>') || uri.includes('<password>')) {
    throw new Error('MONGODB_URI is not configured with valid MongoDB Atlas credentials in .env');
  }

  client = new MongoClient(uri, {
    serverApi: {
      version: ServerApiVersion.v1,
      strict: true,
      deprecationErrors: true,
    },
  });

  await client.connect();
  db = client.db(dbName);
  await db.command({ ping: 1 });

  return db;
}

/**
 * Returns the active database instance if connected.
 * @returns {import('mongodb').Db | null}
 */
function getDB() {
  return db;
}

function getClient() {
  return client;
}

/**
 * Pings MongoDB Atlas to check database health.
 * @returns {Promise<{ connected: boolean, message: string }>}
 */
async function pingDB() {
  try {
    const database = await connectDB();
    await database.command({ ping: 1 });
    return { connected: true, message: 'MongoDB Atlas connected' };
  } catch (error) {
    return { connected: false, message: error.message };
  }
}

export {
  connectDB,
  getDB,
  getClient,
  pingDB,
};
