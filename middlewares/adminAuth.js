const jwt = require("jsonwebtoken");
const config = require("../config/index");
const logger = require("../config/logger");

const authenticateAdmin = (req, res, next) => {
  const token =
    req.cookies?.adminAccessToken ||
    req.headers["authorization"]?.split(" ")[1];

  if (!token) {
    return res.status(401).json({ message: "ADMIN_AUTH_REQUIRED" });
  }

  try {
    const decoded = jwt.verify(token, config.security.jwtSecret);
    if (decoded.role !== "admin") {
      return res.status(403).json({ message: "Admin access required" });
    }
    req.admin = decoded;
    next();
  } catch (error) {
    logger.error(`Invalid Admin Token: ${error.message}`);
    return res.status(401).json({ message: "ADMIN_TOKEN_EXPIRED" });
  }
};

module.exports = authenticateAdmin;
