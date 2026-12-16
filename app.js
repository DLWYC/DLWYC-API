require("./config/instrument.js"); // Sentry instrumentation

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const cookieParser = require("cookie-parser");

const config = require("./config/index.js");
const connectDB = require("./config/database.js");
const logger = require("./config/logger.js");
const corsOption = require("./config/cors.js");
const mongoose = require("mongoose");

const app = express();
app.use(helmet());
app.use(cors(corsOption));
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cookieParser());

const PORT = config.port;

// Routes
const authenticationRoutes = require("./routes/Authentication/authentication.js");
const userDashboardRoutes = require("./routes/User/userDashboard.js");
const userFamilyRoutes = require("./routes/User/userFamily.js");
const eventsRoutes = require("./routes/Events/events.js");
const hostelRoutes = require("./routes/User/hostel.js");
const adminRoutes = require("./routes/Admin/admin.js");
const registrationUnitRoutes = require("./routes/RegistrationUnit/registrationUnit.js");
const { ensureDefaultAdmin } = require("./models/admin.js");

app.use("/api/auth", authenticationRoutes);
app.use("/api/user", userDashboardRoutes);
app.use("/api/family", userFamilyRoutes);
app.use("/api/events", eventsRoutes);
app.use("/api/room", hostelRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/registration-unit", registrationUnitRoutes);

app.get("/health", (req, res) =>
  res.json({
    ok: true,
    uptime: process.uptime(),
    dbState: mongoose.connection.readyState,
  }),
);

async function startServer() {
  try {
    await connectDB();
    logger.info("Database Connected Successfully");
    await ensureDefaultAdmin();
    app.listen(PORT, "0.0.0.0", () =>
      logger.info(`Server running on port ${PORT}`),
    );
  } catch (error) {
    logger.fatal("Failed to start server", error);
  }
}

startServer();
