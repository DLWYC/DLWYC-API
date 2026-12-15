const jwt = require("jsonwebtoken");
const config = require("../config/index");
const logger = require("../config/logger");

const authenticateRegistrationUnit = (req, res, next) => {
  const token =
    req.cookies?.regUnitAccessToken ||
    req.headers["authorization"]?.split(" ")[1];

  if (!token) {
    return res.status(401).json({ message: "REG_UNIT_AUTH_REQUIRED" });
  }

  try {
    const decoded = jwt.verify(token, config.security.jwtSecret);
    if (decoded.role !== "registration_unit") {
      return res
        .status(403)
        .json({ message: "Registration Unit access required" });
    }
    req.officer = decoded;
    next();
  } catch (error) {
    logger.error(`Invalid Registration Unit Token: ${error.message}`);
    return res.status(401).json({ message: "REG_UNIT_TOKEN_EXPIRED" });
  }
};

module.exports = authenticateRegistrationUnit;
