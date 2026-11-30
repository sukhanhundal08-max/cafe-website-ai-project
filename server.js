const app = require('./index');

const port = Number(process.env.PORT) || 3000;
app.listen(port, () => {
  console.log(`The Nook is running at http://localhost:${port}`);
  if (!process.env.TURSO_DATABASE_URL) {
    console.log('Using the local SQLite database. Add Turso credentials for shared production data.');
  }
});
