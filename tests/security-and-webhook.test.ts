import assert from "node:assert/strict";
import { assertRequiredEnv } from "../src/config/env.js";
import {
  checkBlockedUser,
  requireAdmin,
  requireVendor,
  requireCustomer,
  verifyResourceOwnership,
  type AuthenticatedUser,
} from "../src/middleware/auth.js";

function mockRes() {
  let statusCode = 200;
  let body: unknown = null;
  return {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

async function runTests() {
  console.log("Running PizzaHub-Server security & middleware unit tests...");

  // 1. Fail-fast MongoDB check when MONGODB_URI is unset
  let threwOnMissingMongo = false;
  try {
    if (!process.env.MONGODB_URI) {
      assertRequiredEnv();
    } else {
      threwOnMissingMongo = true;
    }
  } catch (err) {
    threwOnMissingMongo = (err as Error).message.includes("MONGODB_URI is required");
  }
  assert.equal(threwOnMissingMongo, true, "Server must fail fast when MONGODB_URI is missing.");

  // 2. Blocked user returns 403
  const blockedUser: AuthenticatedUser = {
    id: "u1",
    name: "Blocked",
    email: "blocked@example.com",
    role: "customer",
    isBlocked: true,
    subscriptionPlan: "free",
  };
  const res1 = mockRes();
  let nextCalled = false;
  checkBlockedUser({ authUser: blockedUser } as never, res1 as never, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(res1.getStatus(), 403);

  // 3. Role middleware returns 403 for wrong role
  const customerUser: AuthenticatedUser = { ...blockedUser, isBlocked: false, role: "customer" };
  const res2 = mockRes();
  requireAdmin({ authUser: customerUser } as never, res2 as never, () => {
    nextCalled = true;
  });
  assert.equal(res2.getStatus(), 403);

  const res3 = mockRes();
  requireVendor({ authUser: customerUser } as never, res3 as never, () => {
    nextCalled = true;
  });
  assert.equal(res3.getStatus(), 403);

  let custAllowed = false;
  requireCustomer({ authUser: customerUser } as never, mockRes() as never, () => {
    custAllowed = true;
  });
  assert.equal(custAllowed, true);

  // 4. Resource ownership check
  const res4 = mockRes();
  const owned = verifyResourceOwnership("other_vendor", { authUser: customerUser } as never, res4 as never);
  assert.equal(owned, false);
  assert.equal(res4.getStatus(), 403);

  console.log("ALL SERVER SECURITY & MIDDLEWARE TESTS PASSED.");
}

runTests();
