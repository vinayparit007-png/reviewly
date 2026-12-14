import math
from decimal import Decimal


class Invoice(BaseModel):
    def total(self, items):
        return sum(price_of(i) for i in items)


@cached
def price_of(item):
    return Decimal(item["price"]) * item.get("qty", 1)
