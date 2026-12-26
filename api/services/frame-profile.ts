// Pin the same minimal proxy, native owner implementation, and CREATE2 bootstrap as
// Pali. An ordinary type-6 transaction can authorize a different account policy.
export const implementation = "0x71e9258f6075db445bb4efef14c1336610e0d0c3";
export const implementationHash = "0xbfb53b6376b6c3891b8a39711240d0b11e3480fde15030f891170ad223f10ab6";
export const proxy = "0x363d3d373d3d3d363d73" + implementation.slice(2) + "5af43d82803e903d91602b57fd5bf3";
export const factory = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
export const factoryHash = "0x2fa86add0aed31f33a762c9d88e807c475bd51d0f52bd0955754b2608f7e4989";
export const creationHash = "0x5b9d4c6bea924f4b628b3ac159397aa794fd3b089f6fc5ba87a67048bee10ad9";
